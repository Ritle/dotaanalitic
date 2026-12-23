import assert from 'node:assert/strict';
import decisions from './reviewed-qualifiers.json' with {type:'json'};
import {digest} from './store.mjs';

// Only records shipped with the reviewed server code authorize admission.
export function qualifierAdmission(batch,league,now){
 return matchQualifierDecision(batch,league,now,decisions);
}
export function matchQualifierDecision(batch,league,now,records){
 if(!batch.qualifierReview)return null;
 const matches=records.filter(r=>digest(JSON.stringify(r))===batch.qualifierReview);
 assert(matches.length===1,'unknown_qualifier_review');
 const r=matches[0];
 assert(r.format==='reviewed-qualifier-admission-v1'&&r.scope==='descriptive-only'&&r.reviewer,'review_scope');
 assert(Number.isFinite(Date.parse(r.reviewedAt))&&Date.parse(r.reviewedAt)<=Date.parse(now),'future_review');
 assert(r.leagueId===batch.leagueId&&r.providerTier===league?.tier,'review_league');
 assert(new Set(r.maps.map(m=>m.id)).size===r.maps.length,'duplicate_review_map');
 for(const {id,observation:o} of batch.maps){
  const m=r.maps.find(m=>m.id===id);
  assert(m&&digest(o.rawBody)===m.sourceSha256&&o.source.payloadSha256===m.sourceSha256,'review_map_source');
  const raw=JSON.parse(o.rawBody);
  assert(String(raw.match_id)===id&&String(raw.leagueid)===r.leagueId&&String(raw.series_id)===m.seriesId,'review_map_binding');
  assert(raw.start_time*1000===Date.parse(m.startedAt)&&raw.duration===m.duration&&raw.radiant_win===m.radiantWin,'review_map_result');
  assert(String(raw.radiant_team_id)===m.radiantTeamId&&String(raw.dire_team_id)===m.direTeamId,'review_map_teams');
 }
 return r;
}
