import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {requestExplorer} from './clock-source-http.mjs';
import {verifyPage} from './bo3-fresh-paired-source.mjs';

const inputs={
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  confirmed:['.tools/s309-bo3-early-pair-history-r1.json','57b338f3c56c28bf34a0c85f0725348e9cfc7fc82bac063d993c603b9ff741c3'],
  archive:['.tools/s309-bo3-early-archive-coverage-r1.json','29611bad4db8ffa3f5ad81163aeb45a6697b53aff1c0f30275d68b6b925176a7']
};
const since=Date.parse('2024-01-01T00:00:00Z')/1000;
const id=x=>typeof x==='string' && /^[1-9]\d*$/.test(x);
const slots=[0,1,2,3,4,128,129,130,131,132];

export function selectPilot(rows,controls) {
  const groups=Map.groupBy(rows.filter(r=>!controls.has(r.id)),r=>r.league);
  const sample=[...groups.values()].flatMap(group=>{
    const ordered=group.toSorted((a,b)=>a.cutoff.localeCompare(b.cutoff,'en')||a.id.localeCompare(b.id,'en'));
    assert(ordered.length>=2);
    return [ordered[0],ordered.at(-1)];
  });
  return [...rows.filter(r=>controls.has(r.id)),...sample];
}

export function queryFor(target,excluded,after=null) {
  assert(after===null || id(after));
  assert(target.keys.length===2 && target.keys.every(k=>k.split('/').length===5));
  const accounts=target.keys.flatMap(k=>k.split('/'));
  assert(accounts.every(id) && new Set(accounts).size===10);
  assert(excluded.length && excluded.every(id) && id(target.cutoff));
  const cutoff=BigInt(target.cutoff);
  assert(cutoff%1000000n===0n && cutoff>BigInt(since)*1000000n);
  const a=accounts[0],b=accounts[5];
  return `SELECT m.match_id::text AS id,m.leagueid::text AS league,m.series_id::text AS series,
    m.start_time,m.duration,l.tier,m.lobby_type,
    (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
      FROM player_matches p WHERE p.match_id=m.match_id) AS players,
    count(*) OVER()::int AS total
    FROM player_matches a JOIN player_matches b ON a.match_id=b.match_id
    JOIN matches m ON m.match_id=a.match_id JOIN leagues l ON l.leagueid=m.leagueid
    WHERE a.account_id=${a} AND b.account_id=${b} AND m.lobby_type=1
      AND l.tier IN ('professional','premium') AND m.radiant_win IS NOT NULL
      AND m.start_time>=${since} AND m.duration>0 AND m.start_time+m.duration<${cutoff/1000000n}
      AND m.leagueid NOT IN (${excluded.join(',')})${after===null?'':` AND m.match_id>${after}`}
    ORDER BY m.match_id LIMIT 400`;
}

export function checkRows(rows,target,excluded,total=rows.length) {
  const candidates=[];
  let incompleteSlots=0;
  const anchors=target.keys.map(k=>k.split('/')[0]);
  const expectedKeys=target.keys.toSorted();
  assert(rows.length<=400,'Explorer page exceeds query limit');
  for (const map of rows) {
    assert.equal(map.total,total,'truncated Explorer page');
    assert(id(map.id) && id(map.league) && !excluded.includes(map.league));
    assert(['professional','premium'].includes(map.tier) && map.lobby_type===1);
    assert(Number.isSafeInteger(map.start_time) && Number.isSafeInteger(map.duration) &&
      map.start_time>=since && map.duration>0 && BigInt(map.start_time+map.duration)*1000000n<BigInt(target.cutoff));
    assert(Array.isArray(map.players) && anchors.every(a=>map.players.some(p=>p[1]===a)));
    const ids=map.players.map(p=>p[1]);
    if (map.players.length!==10 || !slots.every((slot,i)=>slot===map.players[i][0]) ||
        !ids.every(id) || new Set(ids).size!==10) {
      incompleteSlots++;
      continue;
    }
    const keys=[ids.slice(0,5).sort().join('/'),ids.slice(5).sort().join('/')].sort();
    if (keys.every((key,i)=>key===expectedKeys[i])) {
      candidates.push({id:map.id,league:map.league,series:map.series,start:map.start_time,
        end:map.start_time+map.duration});
    }
  }
  return {returned:rows.length,incompleteSlots,candidates};
}

async function evaluate(directory,budget,frozen) {
  const [parent,confirmed,archive]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.equal(archive.summary.targetsWithCandidates,0);
  const controls=new Map(confirmed.rows.map(r=>[r.target.id,r.series.maps]));
  const sample=selectPilot(parent.rows,controls);
  assert.deepEqual([controls.size,sample.length],[2,10]);
  const excluded=parent.excludedEditions;
  const rows=[],receipts={};
  for (const target of sample) {
    const query=queryFor(target,excluded),path=join(directory,sha(query)+'.json');
    let receipt,received=false;
    try {receipt=frozen?frozen[target.id]:JSON.parse(await readFile(path));}
    catch(error) {
      if (error.code!=='ENOENT' || !budget) throw error;
      receipt=await requestExplorer(query,budget);
      received=true;
    }
    assert(receipt,'missing Explorer receipt for '+target.id);
    const checked=checkRows(verifyPage(receipt,query),target,excluded);
    if (controls.has(target.id)) {
      const found=new Set(checked.candidates.map(m=>m.id));
      assert(controls.get(target.id).every(id=>found.has(id)),'control maps missing for '+target.id);
    }
    if (received) await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx'});
    receipts[target.id]=receipt;
    rows.push({id:target.id,league:target.league,cutoff:target.cutoff,expected:controls.get(target.id)??[],...checked});
  }
  return {format:'bo3-rematch-explorer-pilot-v1',purpose:'development_only',independent:false,deployable:false,
    inputs,excluded,historyFrom:'2024-01-01T00:00:00.000Z',rows,receipts};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,source,out,...rest]=process.argv.slice(2);
  assert(['capture','replay'].includes(mode) && source && out && !rest.length);
  const frozen=mode==='replay'?JSON.parse(await readFile(source,'utf8')):null;
  if (frozen) assert.equal(frozen.format,'bo3-rematch-explorer-pilot-v1');
  else await mkdir(source,{recursive:true});
  const db=mode==='capture'?createDatabase(process.env.DATABASE_URL):null;
  try {
    const budget=db && new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    const report=await evaluate(source,budget,frozen?.receipts),body=JSON.stringify(report,null,2)+'\n';
    if (frozen) assert.deepEqual(report,frozen);
    await writeFile(out,body,{flag:'wx'});
    console.log(sha(body),JSON.stringify(report.rows));
  } finally {await db?.destroy();}
}
