// Identical lineups and cutoffs for working and isolated inventory snapshots.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { canonicalContextJson, prepareReleaseHistory, resolveIdentity } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { verifiedSlots } from './bo3-summer-screen.mjs';

const mode=process.argv[2];
const extended=process.argv[3]==='extended';
assert(['capture','build','verify'].includes(mode) && (process.argv.length===3 || (extended && mode!=='capture' && process.argv.length===4)));
const E='docs/evidence/s3-09-', sourcePath=E+'four-edition-first-lineups.json';
const reportPath=E+'four-edition-'+(extended?'extended':'local')+'-history.json';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const hashes={};
async function read(path) {
  const bytes=await readFile(path);
  hashes[path]=sha(bytes);
  return JSON.parse(path.endsWith('.gz')?gunzipSync(bytes):bytes);
}
const scope=await read(E+'ti-wallachia-s6-scope.json');
const summer=await read(E+'bo3-summer-screen.json');
const ewc=await read(E+'bo3-summer-sources.json.gz');
const slam=await read(E+'essence-ii-scope.json');
const targets=[], excludedMaps=new Set();
function add(edition,maps,rows) {
  const byId=new Map(maps.map(m=>[m.match_id,m]));
  for(const id of byId.keys()) excludedMaps.add(id);
  for(const {series,gameIds} of rows) {
    const games=gameIds.map(id=>byId.get(id));
    assert(games.every(g=>g?.series_id===series && g.series_type===1));
    const first=games.sort((a,b)=>a.start_time-b.start_time)[0];
    targets.push({edition,series,first:first.match_id,start:first.start_time});
  }
}
for(const [edition,tag] of [['18324','ti-2025'],['18920','wallachia-s6'],['17419','slam-iv']]) {
  const source=await read(E+tag+'-membership.json.gz');
  const selected=edition==='17419'?slam.editions[edition].rows.filter(r=>!r.reasons.length):scope.editions[edition].rows.filter(r=>!r.excluded);
  add(edition,source.maps.data,selected.map(r=>({series:r.series,gameIds:r.maps})));
}
add('18375',ewc.openDota.rows.filter(m=>m.leagueid===18375),
  summer.editions['18375'].rows.filter(r=>!r.archiveOverlap && r.exactMembership).map(r=>({series:r.seriesId,gameIds:r.mapIds})));
assert.equal(targets.length,scope.upper);
assert.equal(new Set(targets.map(t=>t.series)).size,targets.length);
assert.equal(new Set(targets.map(t=>t.first)).size,targets.length);
const ids=targets.map(t=>t.first);
if(mode==='capture') {
  assert(ids.every(id=>/^[1-9]\d*$/.test(id)));
  const url=new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',`SELECT match_id::text, json_agg(json_build_array(player_slot,account_id::text) ORDER BY player_slot) AS slots
    FROM player_matches WHERE match_id IN (${ids.join(',')}) GROUP BY match_id ORDER BY match_id LIMIT 501`);
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)});
  assert.equal(res.status,200);
  const bytes=Buffer.from(await res.arrayBuffer()),body=JSON.parse(bytes);
  assert.equal(body.err,null);
  assert(body.rows.length<=ids.length && new Set(body.rows.map(r=>r.match_id)).size===body.rows.length);
  for(const row of body.rows) {assert(ids.includes(row.match_id));assert.deepEqual(Object.keys(row).sort(),['match_id','slots']);}
  await writeFile(sourcePath,JSON.stringify({url:url.href,fetchedAt:new Date().toISOString(),payloadSha256:sha(bytes),rows:body.rows})+'\n',{flag:'wx'});
} else {
  const source=await read(sourcePath);
  const lineups=new Map(source.rows.map(r=>[r.match_id,r.slots]));
  const replay=await read('.tools/s309-wallachia-replayed-import-profiles-'+(extended?'four-edition':'ti-s6')+'.json');
  assert.equal(replay.workingBusinessWrites,0);
  async function coverage(path) {
    const {history,inventory}=prepareReleaseHistory(await read(path));
    assert(!history.syntheticOnly && Date.parse(inventory.source.request.snapshotAt)>=Date.parse(source.fetchedAt));
    const prior=history.maps.filter(m=>!excludedMaps.has(m.matchId));
    const bound=new Map(), rows=[];
    for(const t of targets) {
      const slots=lineups.get(t.first);
      if(!verifiedSlots(slots)) {rows.push({...t,ready:false,reasons:['INCOMPLETE_FIRST_MAP_ACCOUNTS']});continue;}
      const players=slots.map(([,accountId])=>{
        if(!bound.has(accountId)) bound.set(accountId,resolveIdentity(history.identities,accountId,null).playerId);
        return {accountId,playerId:bound.get(accountId)};
      });
      if(players.some(p=>!p.playerId) || new Set(players.map(p=>p.playerId)).size!==10) {
        rows.push({...t,ready:false,reasons:['TEN_VERIFIED_IDENTITIES_REQUIRED'],unboundAccounts:players.filter(p=>!p.playerId).map(p=>p.accountId)});continue;
      }
      const cutoff=BigInt(t.start)*1000000n;
      const scoped={...history,maps:prior.filter(m=>BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff)};
      delete scoped.sourceFingerprint;
      const result=createV1FeatureBuilder({...scoped,sourceFingerprint:sha(canonicalContextJson(scoped))})({
        schemaVersion:1,cutoffAtUs:String(cutoff),targetMatchId:t.first,teamA:players.slice(0,5),teamB:players.slice(5),
        lineup:{basis:'actual_lineup_reconstructed',source:'opendota_first_map',selectedAtUs:String(BigInt(Date.parse(source.fetchedAt))*1000n),revision:source.payloadSha256}});
      rows.push({...t,ready:result.status==='ready',reasons:result.reasons,shortHistory:[...result.teamA,...result.teamB]
        .filter(p=>p.maps<5).map(p=>({accountId:p.accountId,maps:p.maps}))});
    }
    return {snapshotAt:inventory.source.request.snapshotAt,eligible:rows.filter(r=>r.ready).length,rows};
  }
  const working=await coverage('.tools/s309-four-edition-working.json');
  const isolated=await coverage(replay.inventory.path);
  assert.equal(hashes[replay.inventory.path],replay.inventory.sha256);
  const report={format:'four-edition-bo3-history-screen-v1',inputs:hashes,denominator:scope.denominator,required:scope.required,
    potential:targets.length,restoredEligibleMaps:replay.newEligible.length,working,isolated,targetSeriesScored:0,registered:false};
  if(extended) {
    const baseline=await read(E+'four-edition-local-history.json');
    assert.deepEqual(working,baseline.working);
    assert.deepEqual(isolated.rows.map(r=>[r.series,r.first,r.start]),baseline.isolated.rows.map(r=>[r.series,r.first,r.start]));
    assert(baseline.isolated.rows.every((r,i)=>!r.ready || isolated.rows[i].ready),'previously ready series lost');
    report.extension={before:baseline.isolated.eligible,profiles:replay.fourEdition.profiles,
      importedMaps:replay.accepted.filter(id=>replay.fourEdition.requested.includes(id)).length,eligibleMaps:replay.fourEdition.eligible.length};
  }
  if(mode==='build') await writeFile(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(report,JSON.parse(await readFile(reportPath)));
  console.log('Working',working.eligible,'Isolated',isolated.eligible,'Required',scope.required);
}
