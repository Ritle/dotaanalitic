import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pinned, sha} from './research-inputs.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';

const inputs={
  'yr24-seven-input.json':'9cd4104d7ba2bf8e237484e4d946619fbaf8ac5d9323c790974ea11137a153ad',
  's3-09-pc2-2024-calendar-r1.json':'529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa',
  'pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d'
};
const captureSha256='1fd1f42f022079cd1aa4fffa5c941a49c892b5b78d8b148e186038b35d41af86';
const [output,archive,...rest]=process.argv.slice(2);
assert(output && !rest.length);
const [history,calendar,ledger]=await Promise.all(Object.entries(inputs).map(([file,digest])=>pinned('.tools/'+file,digest)));
const evidence=archive?JSON.parse(await readFile(archive)).evidence:await pinned('.tools/ti24-metadata-r1.json',captureSha256);
assert.equal(sha(JSON.stringify(evidence)+'\n'),captureSha256);
const edition='7873',leagueId='16935';
const source=history.editions.find(e=>e.edition===edition && e.leagueId===leagueId);
const prior=calendar.editions.find(e=>e.edition===edition);
const stages=source.catalogue.stages;
const maps=history.openDota.rows.filter(r=>String(r.leagueid)===leagueId);
const review=rows=>reviewEdition({...source,stages:{total:stages.length,rows:stages}},
  {leagueId,edition,stages:stages.map(s=>s.id)},rows,{leagueId,candidateSeriesIds:[]},ledger.inventory);
assert.deepEqual(review(maps).meetings,prior.meetings);
const matches=evidence.maps.map(m=>m.data);
assert.equal(new Set(matches.map(m=>m.match_id)).size,matches.length);
const added=[];
for(const m of matches){
  assert.equal(String(m.leagueid),leagueId);
  assert.equal(m.series_type,1);
  const row={leagueid:m.leagueid,match_id:String(m.match_id),series_id:String(m.series_id),
    series_type:m.series_type,start_time:String(m.start_time),duration:m.duration};
  const old=maps.find(r=>r.match_id===row.match_id);
  if(old) assert.deepEqual(old,row);
  else added.push(row);
}
assert.equal(added.length,2);
const updated=review([...maps,...added]);
const fixtures=evidence.panda.data;
assert.deepEqual(fixtures.map(f=>String(f.id)).sort(),prior.meetings.filter(r=>r.status==='time_unresolved').map(r=>r.meetingId).sort());
const results=fixtures.map(f=>{
  assert.equal(String(f.edition),edition);
  assert.equal(f.format,3);
  const row=updated.meetings.find(r=>r.meetingId===String(f.id));
  assert.equal(row.stage,f.stage);
  assert.equal(row.status,'previously_seen');
  assert.equal(row.candidates.length,1);
  const [seriesId]=row.candidates;
  assert.equal(updated.meetings.filter(r=>r.candidates.includes(seriesId)).length,1);
  const group=evidence.valve.data.find(s=>s.id===seriesId && s.type===1);
  const node=source.valve.grid.nodes.find(n=>n.seriesId===seriesId && n.type===2 && n.completed);
  const seriesMaps=matches.filter(m=>String(m.series_id)===seriesId).sort((a,b)=>a.start_time-b.start_time);
  const mapIds=seriesMaps.map(m=>String(m.match_id));
  assert.deepEqual(mapIds,node.maps);
  assert.deepEqual(mapIds,group.maps);
  // This label difference is specific to the two provider records in this edition.
  const names=f.opponents.map(t=>t.id==='129862' && t.name==='Talon Esports'?'Talon':t.name).sort();
  for(const m of seriesMaps){
    assert.deepEqual([m.radiant_team_id,m.dire_team_id].map(String).sort(),group.teams);
    assert.deepEqual(m.teamNames.toSorted(),names);
    assert(ledger.inventory.mapIds.includes(String(m.match_id)));
  }
  return {meetingId:row.meetingId,opponents:f.opponents,seriesId,mapIds,ledgerMapHits:mapIds};
});
assert.equal(updated.counts.previously_seen,updated.finishedBo3);
const report={format:'bo3-ti24-reconciliation-v1',edition,leagueId,inputs,captureSha256,evidence,
  addedMapIds:added.map(r=>r.match_id),results,exposed:updated.counts.previously_seen,
  registryRevisionCount:ledger.revisions.length,registryVerifiedAt:'2026-12-07T22:41:44.557Z',independentlyAdmitted:0,registrationPerformed:false};
await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(report.exposed,results.map(r=>[r.meetingId,r.seriesId,r.mapIds]));
