import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {canonicalContextJson,prepareReleaseHistory,resolveIdentity} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {verifiedSlots} from './bo3-summer-screen.mjs';

const mode=process.argv[2];
assert(['capture','build','verify'].includes(mode) && process.argv.length===3);
const prefix='docs/evidence/s3-09-';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const file=prefix+'slam-iv-first-lineups.json', out=prefix+'slam-iv-local-history.json';
const scopeBytes=await readFile(prefix+'essence-ii-scope.json');
const edition=JSON.parse(scopeBytes).editions['17419'];
const sourceBytes=await readFile(prefix+'slam-iv-membership.json.gz');
assert.equal(sha(sourceBytes),edition.sourceSha256);
const native=JSON.parse(gunzipSync(sourceBytes)).maps.data;
const targets=edition.rows.filter(r=>!r.reasons.length).map(row=>{
  const games=native.filter(m=>row.maps.includes(m.match_id)).sort((a,b)=>a.start_time-b.start_time);
  assert.equal(games.length,row.maps.length);
  return {series:row.series,first:games[0].match_id,start:games[0].start_time};
});
assert.equal(targets.length,8);
if (mode==='capture') {
  const ids=targets.map(t=>t.first);
  assert(ids.every(id=>/^\d+$/.test(id)));
  const url=new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',`SELECT match_id::text,player_slot,account_id::text FROM player_matches
    WHERE match_id IN (${ids.join(',')}) ORDER BY match_id,player_slot LIMIT 101`);
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)});
  assert.equal(res.status,200);
  const bytes=Buffer.from(await res.arrayBuffer()),body=JSON.parse(bytes);
  assert.equal(body.err,null); assert(body.rows.length<101);
  for (const r of body.rows) {
    assert(ids.includes(r.match_id));
    assert.deepEqual(Object.keys(r).sort(),['account_id','match_id','player_slot']);
  }
  await writeFile(file,JSON.stringify({url:url.href,fetchedAt:new Date().toISOString(),sha256:sha(bytes),rows:body.rows},null,2)+'\n',{flag:'wx'});
} else {
  const source=JSON.parse(await readFile(file));
  const snapshotPath='.tools/s309-slam-iv-history.json';
  const snapshot=await readFile(snapshotPath);
  const {inventory,history}=prepareReleaseHistory(JSON.parse(snapshot));
  assert(!history.syntheticOnly && Date.parse(inventory.source.request.snapshotAt)>=Date.parse(source.fetchedAt));
  const allMaps=new Set(native.map(m=>m.match_id));
  // Also isolate every known candidate-edition map in the prospective four-edition cohort.
  const autumn=JSON.parse(await readFile(prefix+'bo3-autumn-scope.json')).source.rows;
  for(const m of autumn.filter(r=>[18324,18920].includes(r.leagueid))) allMaps.add(m.match_id);
  const summer=JSON.parse(gunzipSync(await readFile(prefix+'bo3-summer-sources.json.gz')));
  for(const m of summer.openDota.rows.filter(r=>r.leagueid===18375)) allMaps.add(m.match_id);
  for(const n of [...summer.valve['18375'].rows.nodes,...summer.valve['18375'].rows.series]) for(const id of n.maps) allMaps.add(id);
  const prior=history.maps.filter(m=>!allMaps.has(m.matchId));
  const rows=targets.map(t=>{
    const lineup=source.rows.filter(r=>r.match_id===t.first).map(r=>[r.player_slot,r.account_id]);
    if(!verifiedSlots(lineup)) return {...t,ready:false,reasons:['INCOMPLETE_FIRST_MAP_ACCOUNTS']};
    const players=lineup.map(([,accountId])=>({accountId,playerId:resolveIdentity(history.identities,accountId,null).playerId}));
    if(players.some(p=>!p.playerId) || new Set(players.map(p=>p.playerId)).size!==10)
      return {...t,ready:false,reasons:['TEN_VERIFIED_IDENTITIES_REQUIRED'],unboundAccounts:players.filter(p=>!p.playerId).map(p=>p.accountId)};
    const cutoff=BigInt(t.start)*1000000n;
    const body={...history,maps:prior.filter(m=>BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff)};
    delete body.sourceFingerprint;
    const result=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})({
      schemaVersion:1,cutoffAtUs:String(cutoff),targetMatchId:t.first,teamA:players.slice(0,5),teamB:players.slice(5),
      lineup:{basis:'actual_lineup_reconstructed',source:'opendota_first_map',selectedAtUs:String(BigInt(Date.parse(source.fetchedAt))*1000n),revision:source.sha256}});
    return {...t,ready:result.status==='ready',reasons:result.reasons,minimumPriorMaps:result.coverage.minimumPlayerMaps,
      shortHistory:[...result.teamA,...result.teamB].filter(p=>p.maps<5).map(p=>({accountId:p.accountId,earlierMaps:p.maps}))};
  });
  const report={format:'slam-iv-conditional-input-screen-v1',scopeSha256:sha(scopeBytes),lineupsSha256:sha(await readFile(file)),
    snapshotPath,snapshotSha256:sha(snapshot),snapshotAt:inventory.source.request.snapshotAt,ready:rows.filter(r=>r.ready).length,
    rows,targetSeriesScored:0,registered:false};
  if(mode==='build') await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(report,JSON.parse(await readFile(out)));
  console.log('Ready',report.ready,'of',rows.length);
}
