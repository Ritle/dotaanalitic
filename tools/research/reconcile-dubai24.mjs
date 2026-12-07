import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pinned, sha} from './research-inputs.mjs';

const inputs = {
  panda:['s3-09-pc2-2024-calendar-panda-r1.json','682832269c2b0e4cf1aff8c357960ff5377a7f8aea4473011eb8f65b68f0e7cd'],
  calendar:['s3-09-pc2-2024-calendar-r1.json','529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa'],
  history:['panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'],
  ledger:['pc2-panel-503-ledger-r1.json','7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d']
};
const pins = {
  pairs:'923524266ab5745d6fd62cdb9dd26d09897f64a6044e289ce21afc8d51f8bb90',
  valve:'e7b5163644881a8c0aad8ef5b2504491d36286420dd79d77ee44a2d4ee28fa50',
  map1:'d9d6f225759092788b87bd20e9f38768d2209abd6a17aa932485ded58c326ef7'
};
const [output,archive,...rest]=process.argv.slice(2);
assert(output && !rest.length);
const [panda,calendar,history,ledger]=await Promise.all(Object.values(inputs).map(([file,digest])=>pinned('.tools/'+file,digest)));
const evidence=archive?JSON.parse(await readFile(archive)).evidence:{};
for (const [key,digest] of Object.entries(pins)) {
  if (!archive) evidence[key]=await pinned('.tools/s3-09-pc2-dubai24-'+key+'-r1.json',digest);
  assert.equal(sha(JSON.stringify(evidence[key])+'\n'),digest);
}
const {pairs,valve,map1}=evidence;
const edition=calendar.editions.find(e=>e.edition==='7130' && e.leagueId==='16169');
const [open]=edition.meetings.filter(m=>m.status==='time_unresolved');
assert.equal(open.meetingId,'906128');
assert.equal(edition.meetings.filter(m=>m.status==='previously_seen').length,12);
const schedule=panda.meetings['7130'].rows;
const fixture=schedule.find(m=>String(m.id)===open.meetingId);
const entry=pairs.panda.fixtures.find(m=>m.meetingId===open.meetingId);
assert.equal(entry.stage,fixture.stage);
assert.equal(fixture.games.length,2);
const teamNames=entry.opponents.map(t=>t.name).sort();
const [native]=pairs.native.rows.filter(r=>r.match_id==='7586714779');
assert.deepEqual([native.radiant_name,native.dire_name].sort(),teamNames);
const teamIds=[native.radiant_team_id,native.dire_team_id].sort();
const map=history.metadata.rows.find(r=>r.match_id===native.match_id);
assert.equal(String(map.leagueid),'16169');
assert.equal(map.series_type,1);
assert.equal(map.series_id,native.series_id);
assert(valve.nodes.some(n=>n.completed && n.type===2 && n.seriesId===map.series_id && n.maps.includes(map.match_id)));
assert(valve.series.some(s=>s.id===map.series_id && s.maps.includes(map.match_id) && JSON.stringify(s.teams)===JSON.stringify(teamIds)));
const start=Number(map.start_time)*1000, end=start+map.duration*1000;
const slots=schedule.flatMap(m=>m.games.filter(g=>g.status==='finished' && !g.forfeit &&
  Date.parse(g.beginAt)<=start && end<=Date.parse(g.endAt)).map(g=>[String(m.id),g.position]));
assert.deepEqual(slots,[[entry.meetingId,2]]);
assert(ledger.inventory.mapIds.includes(native.match_id));

// The other Valve group overlaps the proven map. Leave its slot unassigned.
const other=map1.map;
assert.equal(other.leagueid,16169);
assert.deepEqual([String(other.radiant_team_id),String(other.dire_team_id)].sort(),teamIds);
assert(valve.series.some(s=>s.id===String(other.series_id) && s.maps.includes(String(other.match_id))));
const overlapSeconds=Math.min(end/1000,other.start_time+other.duration)-Math.max(start/1000,other.start_time);
assert(overlapSeconds>0);
const result={format:'bo3-dubai24-reconciliation-v1',inputs,pins,evidence,meetingId:open.meetingId,teamNames,
  provenMap:{id:map.match_id,seriesId:map.series_id,slot:2,startUtc:new Date(start),endUtc:new Date(end),ledgerHit:true},
  otherMap:{id:String(other.match_id),seriesId:String(other.series_id),slot:null,overlapSeconds},
  registryRevisionCount:ledger.revisions.length,previouslyMapped:12,exposed:13,independentlyAdmitted:0,registrationPerformed:false};
await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(result.provenMap,result.otherMap);
