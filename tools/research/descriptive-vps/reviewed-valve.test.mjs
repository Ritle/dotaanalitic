import test from 'node:test';
import assert from 'node:assert/strict';
import {digest} from './store.mjs';
import {readFile} from 'node:fs/promises';
import decisions from './reviewed-valve.json' with {type:'json'};
import {matchValveDecision,valveAdmission} from './reviewed-valve.mjs';

const now='2026-01-03T00:00:00.000Z';
function fixture(){
 const raw={match_id:9001,start_time:1767225600,duration:60,match_outcome:2,
  tourney:{league_id:2,radiant_team_id:11,dire_team_id:12}};
 const rawBody=JSON.stringify(raw),items=[{rawBody,receipt:{bodySha256:digest(rawBody)}}];
 const review={format:'reviewed-valve-admission-v1',scope:'descriptive-only',reviewer:'synthetic test',reviewedAt:now,
  leagueId:'2',providerTier:'excluded',provenanceSha256:'a'.repeat(64),exposureSha256:'b'.repeat(64),
  maps:[{id:'9001',sourceSha256:digest(rawBody),startedAt:'2026-01-01T00:00:00.000Z',duration:60,radiantWin:true,radiantTeamId:'11',direTeamId:'12'}]};
 return {batch:{leagueId:'2',valveReview:digest(JSON.stringify(review))},league:{tier:'excluded'},items,review};
}
test('only server-shipped Valve review may authorize the exact protocols',()=>{
 const f=fixture();
 assert.equal(matchValveDecision(f.batch,f.league,f.items,now,[f.review]),f.review);
 assert.equal(valveAdmission({leagueId:'2'},f.league,f.items,now),null);
 assert.throws(()=>valveAdmission(f.batch,f.league,f.items,now),/unknown_valve_review/);
});
test('shipped admission covers only the exposed seven whole meetings and preserves provider classification',async()=>{
 const bytes=await readFile(new URL('../../../docs/evidence/epl-sea-provenance-20261226.json',import.meta.url));
 const audit=JSON.parse(bytes);
 const receipt=JSON.parse(await readFile(new URL('../../../docs/evidence/epl-sea-exposure-receipt-20261226.json',import.meta.url)));
 const report=JSON.parse(await readFile(new URL('../../../docs/evidence/epl-sea-valve-admission-20261226.json',import.meta.url)));
 const review=decisions.find(r=>digest(JSON.stringify(r))===report.valveReview);assert(review);
 assert.equal(review.providerTier,'excluded');assert.equal(review.scope,'descriptive-only');
 assert.equal(review.provenanceSha256,digest(bytes));assert.equal(review.exposureSha256,receipt.snapshotSha256);
 assert.deepEqual(review.maps.map(m=>m.id).sort(),audit.mapIds);
 assert.deepEqual(review.meetings.flatMap(m=>m.mapIds).sort(),audit.mapIds);
 assert.deepEqual(review.maps,report.maps);assert.equal(review.meetings.length,7);
 for(const m of review.meetings){
  assert.equal(m.mapIds.length,m.cloudWins+m.opponentWins);
  assert.equal(Math.max(m.cloudWins,m.opponentWins),2);
  assert.equal(m.resultCorroboration,'whole-meeting-score');
  assert.equal(m.individualMapWinnersIndependentlyVerified,false);
 }
});
test('review rejects changed scope, content, timestamps, outcomes, teams and partial batches',()=>{
 const mutations=[
  f=>f.batch.leagueId='3',f=>f.league.tier='professional',f=>f.items=[],
  f=>f.items.push(f.items[0]),f=>f.items[0].rawBody+=' ',f=>f.items[0].receipt.bodySha256='f'.repeat(64),
  f=>f.review.maps.push({...f.review.maps[0],id:'9002'}),f=>f.review.maps.push(f.review.maps[0]),
  f=>f.review.reviewedAt='2027-01-01T00:00:00.000Z',f=>f.review.scope='training',
  f=>f.review.maps[0].startedAt='2026-01-01T00:01:00.000Z',f=>f.review.maps[0].duration=61,
  f=>f.review.maps[0].radiantWin=false,f=>f.review.maps[0].radiantTeamId='12',
  f=>f.review.maps[0].direTeamId='11',f=>f.review.provenanceSha256='bad'
 ];
 for(const change of mutations){const f=fixture();change(f);f.batch.valveReview=digest(JSON.stringify(f.review));
  assert.throws(()=>matchValveDecision(f.batch,f.league,f.items,now,[f.review]));}
});
