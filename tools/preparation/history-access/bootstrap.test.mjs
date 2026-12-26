import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareBootstrap,registrySources} from './bootstrap.mjs';
import {decide} from './policy.mjs';
import {fixture as membership} from './fixtures.mjs';

const now='2026-12-26T17:00:00.000Z';
function fixture(){
 const local={sources:[
  {kind:'league_scope',sha256:'a'.repeat(64),leagueIds:['2']},
  {kind:'meeting_scope',sha256:'b'.repeat(64),leagueIds:['3'],meetingIds:['701']},
  {kind:'pending_window',sha256:'c'.repeat(64),from:'2027-01-08T00:00:00.000Z',until:'2027-02-02T00:00:00.000Z'}
 ],bindings:[{slot:'701',seriesId:'501',mapIds:['9001','9002']}],bindingsSha256:'d'.repeat(64)};
 const registry={format:'history-protection-registry-audit-v1',checkedAt:now,
  claimsInstalled:false,receiptsInstalled:false,exposureRevisions:['e'.repeat(64)],
  headerDiscovery:{prefixBytes:4096,exhaustive:false,candidates:[]},
  sources:registrySources.map((pin,i)=>({...pin,storedAt:now,status:i<2?'registered':null,
   leagueIds:i<2?['4']:null,meetingIds:i<2?null:['701'],
   bindings:i<2?[{leagueId:'4',seriesId:'502',mapIds:['9003'],meetingId:null}]:null}))};
 return {local,registry};
}
test('merges legacy scopes and full bindings without registering pending plans or opening outcomes',()=>{
 const {local,registry}=fixture(),r=prepareBootstrap(local,registry,now);
 assert.deepEqual(r.policyCandidate.protectedLeagues,['2','3','4']);
 assert.deepEqual(r.policyCandidate.protectedSeries,['501','502']);
 assert.deepEqual(r.policyCandidate.protectedMaps,[]);
 assert.equal(r.counts.maps,3);assert.equal(r.counts.meetings,1);
 assert.equal(r.registrationPerformed,false);assert.equal(r.pendingWindowsAreRegistrations,false);
 assert.equal(r.admissionAllowed,false);assert.equal(r.policyCandidate.coverageComplete,false);
 assert.equal(r.policyCandidate.protectedWindows[0].leagueIds.length,0);
});
test('installing empty claims tables cannot turn a bootstrap draft into permission',()=>{
 const {local,registry}=fixture();registry.claimsInstalled=registry.receiptsInstalled=true;
 const r=prepareBootstrap(local,registry,now);
 assert.equal(r.status,'blocked');assert(r.blockers.includes('legacy_writer_cutover_required'));
 const f=membership();f.policy=r.policyCandidate;
 assert.equal(decide(f).reasons.protection_inventory_incomplete,1);
});
test('every reviewed source is required and a changed format is not accepted',()=>{
 for(const change of [r=>r.sources.pop(),r=>r.sources[0].sha256='f'.repeat(64),r=>r.sources[0].format='different']){
  const {local,registry}=fixture();change(registry);assert.throws(()=>prepareBootstrap(local,registry,now));
 }
});
test('unknown or conflicting meeting/map bindings are rejected, not merged by elimination',()=>{
 for(const change of [
  (l,r)=>r.sources[2].meetingIds=['702'],
  l=>l.bindings[0].seriesId=null,
  (l,r)=>r.sources[0].bindings[0].mapIds=['9001'],
  (l,r)=>r.sources[0].bindings[0].meetingId='701',
  (l,r)=>r.sources[0].bindings[0].leagueId='99'
 ]){const {local,registry}=fixture();change(local,registry);assert.throws(()=>prepareBootstrap(local,registry,now));}
});
test('audit age/future clocks and false-like strings never imply an empty installed registry',()=>{
 const {local,registry}=fixture();
 assert.throws(()=>prepareBootstrap(local,registry,'2026-12-26T18:00:00.000Z'));
 assert.throws(()=>prepareBootstrap(local,registry,'2026-12-26T16:59:59.999Z'));
 registry.claimsInstalled='false';assert.throws(()=>prepareBootstrap(local,registry,now));
});
test('unexpected outcome fields are rejected at the metadata boundary',()=>{
 for(const change of [r=>r.winner=true,r=>r.sources[0].probability=0.8,r=>r.sources[0].bindings[0].radiant_win=true]){
  const {local,registry}=fixture();change(registry);assert.throws(()=>prepareBootstrap(local,registry,now),/unexpected_metadata_field/);
 }
});
