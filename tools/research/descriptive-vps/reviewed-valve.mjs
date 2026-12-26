import assert from 'node:assert/strict';
import decisions from './reviewed-valve.json' with {type:'json'};
import {digest} from './store.mjs';

// Request data can select a shipped review, never supply or extend one.
export function valveAdmission(batch,league,items,now){
 return matchValveDecision(batch,league,items,now,decisions);
}
export function matchValveDecision(batch,league,items,now,records){
 if(!batch.valveReview)return null;
 const matches=records.filter(r=>digest(JSON.stringify(r))===batch.valveReview);
 assert.equal(matches.length,1,'unknown_valve_review');
 const r=matches[0];
 assert(r.format==='reviewed-valve-admission-v1'&&r.scope==='descriptive-only'&&r.reviewer,'review_scope');
 assert(/^[a-f0-9]{64}$/.test(r.provenanceSha256)&&/^[a-f0-9]{64}$/.test(r.exposureSha256),'review_evidence');
 assert(Number.isFinite(Date.parse(r.reviewedAt))&&Date.parse(r.reviewedAt)<=Date.parse(now),'future_review');
 assert(r.leagueId===batch.leagueId&&r.providerTier===league?.tier,'review_league');
 assert(r.maps.length>0&&new Set(r.maps.map(m=>m.id)).size===r.maps.length,'duplicate_review_map');
 const ids=items.map(x=>String(JSON.parse(x.rawBody).match_id)).sort();
 assert.deepEqual(ids,r.maps.map(m=>m.id).sort(),'review_map_scope');
 for(const {rawBody,receipt} of items){
  const raw=JSON.parse(rawBody),m=r.maps.find(m=>m.id===String(raw.match_id));
  assert(m&&digest(rawBody)===m.sourceSha256&&receipt.bodySha256===m.sourceSha256,'review_map_source');
  assert(String(raw.tourney?.league_id)===r.leagueId,'review_map_binding');
  assert(raw.start_time*1000===Date.parse(m.startedAt)&&raw.duration===m.duration
   &&[2,3].includes(raw.match_outcome)&&(raw.match_outcome===2)===m.radiantWin,'review_map_result');
  assert(String(raw.tourney.radiant_team_id)===m.radiantTeamId&&String(raw.tourney.dire_team_id)===m.direTeamId,'review_map_teams');
 }
 return r;
}
