import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import decisions from './reviewed-qualifiers.json' with {type:'json'};
import {digest} from './store.mjs';
import {matchQualifierDecision,qualifierAdmission} from './reviewed-qualifiers.mjs';
import {policy} from './feed.mjs';

const now='2026-01-03T00:00:00.000Z';
test('BLAST admissions preserve the original receipt and cover exactly the verified closed stage',async()=>{
 const evidence=name=>readFile(new URL('../../../docs/evidence/'+name+'.json',import.meta.url));
 const deployment=JSON.parse(await evidence('blast-20389-vps-deployment-20261223'));
 const coverage=await evidence('blast-20389-closed-coverage-20261223');
 const report=JSON.parse(coverage);
 const bracket=await evidence('blast-ix-china-qualifier-brackets');
 const prior=await evidence('blast-ix-china-player-history');
 assert.equal(report.bracketSha256,digest(bracket));
 assert.equal(report.previousAuditSha256,digest(prior));
 assert.equal(report.exposureSha256,deployment.exposureSha256);
 const original=decisions.find(r=>digest(JSON.stringify(r))===deployment.first.qualifierReview);
 const additional=decisions.find(r=>r.reviewSha256===digest(coverage));
 assert(original&&additional);
 assert.deepEqual(original.maps.map(m=>m.id),report.archivedIds);
 assert.deepEqual(additional.maps.map(m=>m.id),report.pendingIds);
 const stage=JSON.parse(bracket).leagues.find(l=>String(l.leagueId)===report.leagueId);
 const closed=stage.meetings.flatMap(x=>x.nativeMaps).sort();
 const maps=[...original.maps,...additional.maps];
 assert.deepEqual(maps.map(m=>m.id).sort(),closed);
 assert.equal(new Set(closed).size,closed.length);
 const previous=JSON.parse(prior);
 for(const m of maps){
  const row=report.maps.find(x=>x.id===m.id);
  const source=previous.maps.find(x=>x.id===m.id);
  assert.equal(row.openDotaSource.payloadSha256,m.sourceSha256);
  assert.equal(row.stratzSha256,source.stratzSha256);
  assert.equal(m.seriesId,source.series);
  assert.deepEqual([m.radiantTeamId,m.direTeamId].sort(),row.teams);
 }
});

function fixture(){
 const rawBody=JSON.stringify({match_id:9001,leagueid:2,series_id:3,start_time:1767225600,duration:60,
  radiant_win:true,radiant_team_id:11,dire_team_id:12});
 const r={format:'reviewed-qualifier-admission-v1',scope:'descriptive-only',reviewer:'synthetic-test',
  reviewedAt:'2026-01-02T00:00:00.000Z',leagueId:'2',providerTier:'excluded',maps:[{id:'9001',
   sourceSha256:digest(rawBody),seriesId:'3',startedAt:'2026-01-01T00:00:00.000Z',duration:60,
   radiantWin:true,radiantTeamId:'11',direTeamId:'12'}]};
 const b={leagueId:'2',qualifierReview:digest(JSON.stringify(r)),maps:[{id:'9001',observation:{rawBody,
  source:{payloadSha256:digest(rawBody)}}}]};
 return {r,b,league:{tier:'excluded'}};
}
test('review admits exact map sources and is optional for the existing catalogue path',()=>{
 const {r,b,league}=fixture();
 assert.deepEqual(matchQualifierDecision(b,league,now,[r]),r);
 delete b.qualifierReview;
 assert.equal(matchQualifierDecision(b,league,now,[r]),null);
});
test('untrusted packet cannot register a review or authorize a third map',()=>{
 const {r,b,league}=fixture();
 assert.throws(()=>qualifierAdmission(b,league,now),/unknown_qualifier_review/);
 assert.throws(()=>matchQualifierDecision(b,league,now,[]),/unknown_qualifier_review/);
 assert.throws(()=>matchQualifierDecision(b,league,now,[r,r]),/unknown_qualifier_review/);
 for(const change of [
  b=>b.qualifierReview='f'.repeat(64),b=>b.leagueId='99',
  b=>b.maps.push({...b.maps[0],id:'9002'}),
  b=>b.maps[0].observation.source.payloadSha256='f'.repeat(64),
  b=>{const o=b.maps[0].observation;const x=JSON.parse(o.rawBody);x.duration=61;
   o.rawBody=JSON.stringify(x);o.source.payloadSha256=digest(o.rawBody);},
 ]){
  const copy=structuredClone(b);change(copy);
  assert.throws(()=>matchQualifierDecision(copy,league,now,[r]));
 }
 assert.throws(()=>matchQualifierDecision(b,{tier:'professional'},now,[r]),/review_league/);
 const changed=structuredClone(r);changed.reviewer='other';
 assert.throws(()=>matchQualifierDecision(b,league,now,[changed]),/unknown_qualifier_review/);
});
test('reviewed evidence must bind series, teams, times and final result even when source hash matches',()=>{
 for(const change of [
  r=>r.scope='training',r=>r.reviewer='',r=>r.reviewedAt='2027-01-01T00:00:00.000Z',
  r=>r.reviewedAt='invalid',r=>r.maps.push(r.maps[0]),r=>r.maps[0].seriesId='99',
  r=>r.maps[0].startedAt='2026-01-01T00:00:01.000Z',r=>r.maps[0].duration=61,
  r=>r.maps[0].radiantWin=false,r=>r.maps[0].radiantTeamId='12',r=>r.maps[0].direTeamId='11',
 ]){
  const {r,b,league}=fixture();change(r);b.qualifierReview=digest(JSON.stringify(r));
  assert.throws(()=>matchQualifierDecision(b,league,now,[r]));
 }
});
test('normal feed catalogue cannot supply an internal reviewed-map bypass',()=>{
 const source={provider:'opendota',fetchedAt:now,payloadSha256:'a'.repeat(64)};
 const c={format:'descriptive-feed-catalogue-v1',sourceArtifactSha256:'b'.repeat(64),
  leagueSource:{...source,endpoint:'/leagues'},heroSource:{...source,endpoint:'/heroes'},leagues:[],heroIds:[1]};
 assert.equal(policy(c).leagues.length,0);
 assert.throws(()=>policy({...c,reviewedMapIds:['9001']}));
});
