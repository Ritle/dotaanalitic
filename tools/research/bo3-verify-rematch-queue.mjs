import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {verifySeries} from './bo3-explorer-brackets.mjs';

const inputs={
  index:['.tools/s309-bo3-rematch-explorer-index-r1.json','7dabedda3e0b5708f27db1ed37b0fd7b2ff70033e2565e780173e7025ed1b445'],
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  valve:['.tools/s309-bo3-verify-queue-valve-r1.json','2d2a779b5219e32d1d0b7fc20d18700b598a209a929dcbfe70e6b35b8ad06eba'],
  opendota:['.tools/s309-bo3-verify-queue-opendota-r1.json','46e05cda1b1fe0d879634ff55802876889002f4f9867e0e4f64abf62140ab502'],
  stratz:['.tools/s309-bo3-verify-queue-stratz-r1.json','e6a80201c328bada8323050d349ccb8cd2e39f660b11608d7cda4cdcf44734cf']
};
const sortIds=items=>[...items].sort();

export function reviewBinding(target,candidates,raw,maps,secondary) {
  const {league,series}=candidates[0];
  try {
    const row=verifySeries(target,candidates,raw,maps,secondary);
    return {status:row.countsInHistory?'confirmed':'confirmed_bo2',...row};
  } catch(error) {
    if (error.code!=='ERR_ASSERTION') throw error;
    return {status:'held',target:target.id,cutoff:target.cutoff,league,series,
      candidateIds:candidates.map(m=>m.id),reason:error.message.split('\n')[0],
      actual:error.actual??null,expected:error.expected??null};
  }
}

async function evaluate(replay) {
  const [index,targets]=await Promise.all([pinned(...inputs.index),pinned(...inputs.targets)]);
  const [pilot,early,brackets,...editions]=await Promise.all([
    pinned(...index.references.pilot),pinned(...index.references.confirmed),pinned(...index.references.brackets),
    ...index.documents.map(d=>pinned(d.path,d.sha256))
  ]);
  const sources={};
  for(const name of ['valve','opendota','stratz']) {
    const body=replay?.sources[name]??await readFile(inputs[name][0],'utf8');
    assert.equal(sha(body),inputs[name][1]);
    sources[name]=body;
  }
  const leagues=new Map(JSON.parse(sources.valve).receipts.map(r=>{
    assert.equal(sha(r.body),r.sha256);
    const url=new URL(r.url);
    assert.equal(url.origin+url.pathname,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001');
    assert.equal(url.searchParams.get('league_id'),r.league);
    const raw=JSON.parse(r.body);
    assert.equal(String(raw.info.league_id),r.league);
    return [r.league,raw];
  }));
  const queue=index.queue.filter(s=>s.unresolved.length);
  assert.equal(queue.length,42);
  const ids=sortIds(new Set(queue.flatMap(s=>{
    const catalogue=leagues.get(s.league).series_infos.filter(i=>String(i.series_id)===s.series);
    assert.equal(catalogue.length,1,'series missing from Valve catalogue');
    return catalogue[0].match_ids.map(String);
  })));
  const maps=verifyPage(JSON.parse(sources.opendota),sourceQuery('outcomes',ids));
  assert.deepEqual(sortIds(maps.map(m=>m.id)),ids);
  const byId=new Map(maps.map(m=>[m.id,m]));
  const secondaryReceipt=JSON.parse(sources.stratz);
  assert.equal(secondaryReceipt.url,'https://api.stratz.com/graphql');
  assert.equal(sha(secondaryReceipt.body),secondaryReceipt.sha256);
  const secondary=JSON.parse(secondaryReceipt.body);
  assert(!secondary.errors);
  const discovery=new Map([...pilot.rows,...editions.flatMap(e=>e.rows)].map(r=>[r.id,r]));
  const targetById=new Map(targets.rows.map(t=>[t.id,t]));
  const rows=queue.flatMap(q=>q.unresolved.map(id=>{
    const target=targetById.get(id);
    assert(!targets.excludedEditions.includes(q.league));
    const candidates=discovery.get(id).candidates.filter(m=>m.league===q.league && m.series===q.series);
    assert.deepEqual(sortIds(candidates.map(m=>m.id)),q.targets[id]);
    return reviewBinding(target,candidates,leagues.get(q.league),byId,secondary.data);
  }));
  assert.deepEqual([rows.length,leagues.size,ids.length],[54,10,89]);
  const already=[...early.rows.map(r=>({target:r.target.id,league:r.series.league,series:r.series.id})),
    ...brackets.rows.filter(r=>r.countsInHistory)];
  const eligible=[...already,...rows.filter(r=>r.status==='confirmed')];
  const coveredBefore=new Set(already.map(r=>r.target));
  const coveredAfter=new Set(eligible.map(r=>r.target));
  const summary={
    series:queue.length,bindings:rows.length,maps:ids.length,
    bindingStatus:Object.fromEntries([...Map.groupBy(rows,r=>r.status)].map(([k,v])=>[k,v.length])),
    acceptedUniqueSeries:new Set(eligible.map(r=>r.league+'/'+r.series)).size,
    coveredBefore:coveredBefore.size,coveredAfter:coveredAfter.size,targets:targets.rows.length,
    coverageByEdition:Object.fromEntries([...Map.groupBy(targets.rows,r=>r.league)].map(([edition,group])=>[
      edition,{targets:group.length,before:group.filter(r=>coveredBefore.has(r.id)).length,
        after:group.filter(r=>coveredAfter.has(r.id)).length}
    ]))
  };
  return {format:'bo3-verify-rematch-queue-v1',registration:'385ec80',purpose:'development_only',
    independent:false,deployable:false,availability:targets.availability,inputs,summary,rows,sources};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,replayPath,...rest]=process.argv.slice(2);
  assert(out && !rest.length);
  const replay=replayPath?JSON.parse(await readFile(replayPath,'utf8')):null;
  const result=await evaluate(replay);
  if (replay) assert.deepEqual(result,replay);
  const body=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(result.summary));
  console.log(JSON.stringify(result.rows.filter(r=>r.status==='held')));
}
