import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {queryFor,checkRows} from './bo3-rematch-explorer-pilot.mjs';
import {requestExplorer} from './clock-source-http.mjs';
import {verifyPage} from './bo3-fresh-paired-source.mjs';

const inputs={
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  pilot:['.tools/s309-bo3-rematch-explorer-pilot-r1.json','081f25d93c04308ab501b6f75881825f1e57972f670c1f0a2fb38c462d005e33']
};
const sizes={'17765':26,'17891':34,'18058':36,'18358':35};
const pageSize=400;

export function validatePage(rows,target,excluded,after,expected) {
  const total=rows[0]?.total??0;
  assert(Number.isSafeInteger(total) && total>=0);
  if (expected!==null) assert.equal(total,expected,'Explorer row count changed across pages');
  assert.equal(rows.length,Math.min(pageSize,total),'incomplete Explorer page');
  const checked=checkRows(rows,target,excluded,total);
  let cursor=BigInt(after??0);
  for (const row of rows) {
    assert(BigInt(row.id)>cursor,'Explorer rows out of order');
    cursor=BigInt(row.id);
  }
  return {...checked,remaining:total-rows.length,after:String(cursor)};
}

async function requestWithRetry(query,budget,target) {
  for (let attempt=0;;attempt++) {
    try {return await requestExplorer(query,budget);}
    catch(error) {
      const retryable=['source_rate_limited','TimeoutError'].includes(error.code) ||
        error.name==='TimeoutError' || /OpenDota HTTP (429|5\d\d)\b/.test(error.message);
      const wait=Math.max(error.retryAfterMs??0,2000*2**attempt);
      if (!retryable || wait>120000 || attempt>=3) throw error;
      console.log('retry',target,Math.ceil(wait/1000)+'s');
      await delay(wait+100);
    }
  }
}

async function collect(target,excluded,directory,budget,frozen) {
  const receipts=[],candidates=[];
  let after=null,expected=null,returned=0,incompleteSlots=0,requests=0;
  do {
    const query=queryFor(target,excluded,after),path=join(directory,sha(query)+'.json');
    let receipt,fetched=false;
    try {receipt=frozen?frozen[receipts.length]:JSON.parse(await readFile(path));}
    catch(error) {
      if (error.code!=='ENOENT' || !budget) throw error;
      receipt=await requestWithRetry(query,budget,target.id);
      fetched=true;
    }
    assert(receipt,'missing receipt for '+target.id);
    const checked=validatePage(verifyPage(receipt,query),target,excluded,after,expected);
    if (fetched) {
      await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx'});
      requests++;
    }
    receipts.push(receipt);
    candidates.push(...checked.candidates);
    returned+=checked.returned;
    incompleteSlots+=checked.incompleteSlots;
    after=checked.after;
    expected=checked.remaining;
  } while (expected>0);
  if (frozen) assert.equal(receipts.length,frozen.length);
  return {receipts,requests,row:{id:target.id,league:target.league,cutoff:target.cutoff,returned,incompleteSlots,candidates}};
}

function summarize(rows) {
  const candidates=rows.flatMap(row=>row.candidates);
  const groups=new Set(candidates.filter(m=>m.series && /^[1-9]\d*$/.test(m.series)).map(m=>m.league+'/'+m.series));
  return {targets:rows.length,targetsWithCandidates:rows.filter(r=>r.candidates.length).length,
    returned:rows.reduce((n,r)=>n+r.returned,0),incompleteSlots:rows.reduce((n,r)=>n+r.incompleteSlots,0),
    uniqueCandidateMaps:new Set(candidates.map(m=>m.id)).size,candidateSeries:groups.size,
    candidateLeagues:[...new Set(candidates.map(m=>m.league))].sort()};
}

async function evaluate(edition,directory,budget,frozen) {
  const [parent,pilot]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.deepEqual(parent.excludedEditions,pilot.excluded);
  const already=new Set(pilot.rows.map(row=>row.id));
  const targets=parent.rows.filter(r=>!already.has(r.id));
  assert.equal(targets.length,131);
  const group=targets.filter(r=>r.league===edition).sort((a,b)=>a.cutoff.localeCompare(b.cutoff)||a.id.localeCompare(b.id));
  assert.equal(group.length,sizes[edition]);
  const rows=[],receipts={};
  let requests=0;
  for (const target of group) {
    const saved=frozen?.receipts[target.id];
    if (frozen) assert(Array.isArray(saved),'target missing from report');
    const result=await collect(target,parent.excludedEditions,directory,budget,saved);
    rows.push(result.row);
    receipts[target.id]=result.receipts;
    requests+=result.requests;
    if (budget && (rows.length%5===0 || rows.length===group.length))
      console.log('edition',edition,'progress',rows.length+'/'+group.length,'new pages',requests);
  }
  return {format:'bo3-rematch-explorer-edition-v1',purpose:'development_only',independent:false,deployable:false,
    inputs,edition,excluded:parent.excludedEditions,historyFrom:pilot.historyFrom,summary:summarize(rows),rows,receipts};
}

export function indexCandidates(rows,reviewed) {
  const occurrences=rows.flatMap(r=>r.candidates.map(m=>({...m,target:r.id})));
  const byMap=Map.groupBy(occurrences,m=>m.id);
  for (const maps of byMap.values()) {
    const {target:_,...first}=maps[0];
    for (const {target:__,...row} of maps) assert.deepEqual(row,first,'conflicting candidate map across targets');
  }
  const bySeries=Map.groupBy(occurrences.filter(m=>/^[1-9]\d*$/.test(m.series??'')),m=>m.league+'/'+m.series);
  const queue=[...bySeries.values()].map(group=>{
    const {league,series}=group[0];
    const targets=Object.fromEntries([...Map.groupBy(group,m=>m.target)].map(([target,maps])=>[
      target,[...new Set(maps.map(m=>m.id))].sort()
    ]));
    const unresolved=Object.keys(targets).filter(target=>!reviewed.has(league+'/'+series+'/'+target));
    return {league,series,targets,unresolved};
  }).sort((a,b)=>a.league.localeCompare(b.league)||a.series.localeCompare(b.series));
  const mapsWithoutSeries=[...byMap.values()].filter(group=>!(/^[1-9]\d*$/.test(group[0].series??'')))
    .map(group=>({league:group[0].league,id:group[0].id,targets:group.map(m=>m.target).sort()}));
  return {uniqueMaps:byMap.size,uniqueSeries:queue.length,unresolvedSeries:queue.filter(g=>g.unresolved.length).length,
    queue,mapsWithoutSeries};
}

async function writeIndex(out,files) {
  assert.equal(files.length,4);
  const reports=[];
  for (const path of files) {
    const bytes=await readFile(path),report=JSON.parse(bytes);
    assert.equal(report.format,'bo3-rematch-explorer-edition-v1');
    assert(Object.hasOwn(sizes,report.edition));
    const replay=await evaluate(report.edition,path,null,report);
    assert.deepEqual(replay,report);
    reports.push({path,sha256:sha(bytes),report});
  }
  assert.equal(new Set(reports.map(r=>r.report.edition)).size,4);
  const expanded=reports.flatMap(r=>r.report.rows);
  const pilot=await pinned(...inputs.pilot);
  const references={pilot:inputs.pilot,
    confirmed:['.tools/s309-bo3-early-pair-history-r1.json','57b338f3c56c28bf34a0c85f0725348e9cfc7fc82bac063d993c603b9ff741c3'],
    brackets:['.tools/s309-bo3-explorer-brackets-r1.json','3f5ae8c2121b37c033a9b7ae27036607bca142ee2b3d459598365310046de3f7']};
  const [confirmed,brackets]=await Promise.all([pinned(...references.confirmed),pinned(...references.brackets)]);
  const reviewed=new Set([...confirmed.rows.map(r=>[r.series.league,r.series.id,r.target.id].join('/')),
    ...brackets.rows.map(r=>[r.league,r.series,r.target].join('/'))]);
  const rows=[...pilot.rows,...expanded];
  assert.equal(new Set(rows.map(r=>r.id)).size,141);
  const result={format:'bo3-rematch-explorer-index-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'22b840d',references,expanded:summarize(expanded),overall:summarize(rows),documents:reports.map(({path,sha256,report})=>({
      path,sha256,edition:report.edition,summary:report.summary
    })),...indexCandidates(rows,reviewed)};
  const body=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify({expanded:result.expanded,overall:result.overall,
    uniqueSeries:result.uniqueSeries,unresolvedSeries:result.unresolvedSeries,mapsWithoutSeries:result.mapsWithoutSeries.length}));
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href && process.argv[2]==='index') {
  const [, , ,out,...files]=process.argv;
  assert(out);
  await writeIndex(out,files);
} else if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,edition,source,out,...rest]=process.argv.slice(2);
  assert(['capture','replay'].includes(mode) && Object.hasOwn(sizes,edition) && source && out && !rest.length);
  const replay=mode==='replay'?JSON.parse(await readFile(source,'utf8')):null;
  if (replay) assert.equal(replay.format,'bo3-rematch-explorer-edition-v1');
  else await mkdir(source,{recursive:true});
  const db=replay?null:createDatabase(process.env.DATABASE_URL);
  try {
    const budget=db && new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    const result=await evaluate(edition,source,budget,replay);
    if (replay) assert.deepEqual(result,replay);
    const body=JSON.stringify(result,null,2)+'\n';
    await writeFile(out,body,{flag:'wx'});
    console.log(sha(body),JSON.stringify(result.summary));
  } finally {await db?.destroy();}
}
