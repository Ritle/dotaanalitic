import assert from 'node:assert/strict';
import {test} from 'node:test';
import {assertDraft, summarizeHistory, verifyBundle, sha256} from './bo3-1418-preregistration.mjs';
import {mkdtemp,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const digest='a'.repeat(64);
const cutoff='2026-12-10T00:02:00.000Z';
const asMicros=value=>String(BigInt(Date.parse(value))*1000n);
function history(){
  const identities=Array.from({length:10},(_,i)=>({provider:'opendota',status:'verified',
    externalAccountId:String(10+i),playerId:String(100+i),fetchedAt:'2026-12-09T23:59:00.000Z'}));
  const players=identities.map(x=>({accountId:x.externalAccountId,playerId:x.playerId}));
  return {format:'epl-bo3-history-candidate-v2',usage:'future-window-preparation',evidenceCutoff:cutoff,
    r2:{sha256:digest,frozenAt:'2026-12-09T22:00:00.000Z'},identities,
    maps:[{matchId:'31',seriesKey:'opendota:81',teamA:players.slice(0,5),teamB:players.slice(5),
      startedAtUs:'1760000000000000',completedAtUs:'1760000010000000',
      labelVerifiedAtUs:asMicros('2026-12-10T00:00:00Z'),fetchedAtUs:asMicros('2026-12-10T00:00:01Z'),
      isPro:true,teamAWon:true}]};
}
function draft(){
  return {format:'bo3-1418-preregistration-draft-v1',status:'draft_no_eligible_slot',registeredAt:null,slots:[],
    window:{stageIds:[],from:null,until:null,assessmentAt:null},collectionAllowed:false,forecastAllowed:false,
    deployable:false,runtimeExecutable:false,sourceCommit:'bf30e52f00e450baae3accc695cfd78e7eca3779',
    model:'player-history-weighted-elo-bo3-v1'};
}
test('checks professional history and verified account pairs without running any scoring',()=>{
  assert.deepEqual(summarizeHistory(history(),1,digest),{evidenceCutoff:cutoff,maps:1,nativeSeries:1,verifiedAccountLinks:10});
});
test('a different R2 lineage or a duplicate map cannot stand in for the pinned history',()=>{
  assert.throws(()=>summarizeHistory(history(),1,'b'.repeat(64)),/r2_reference_mismatch/);
  const x=history(); x.maps.push(x.maps[0]);
  assert.throws(()=>summarizeHistory(x,2,digest),/invalid_or_duplicate_map_id/);
});
test('equality to the cutoff fails for outcomes, fetches and identity evidence',()=>{
  for(const field of ['completedAtUs','labelVerifiedAtUs','fetchedAtUs']){
    const x=history();x.maps[0][field]=asMicros(cutoff);
    assert.throws(()=>summarizeHistory(x,1,digest),/history_at_or_after_cutoff/);
  }
  const x=history();x.identities[0].fetchedAt=cutoff;
  assert.throws(()=>summarizeHistory(x,1,digest),/identity_at_or_after_cutoff/);
});
test('rejects non-pro maps, conflicting owners and an identity reused across sides',()=>{
  const x=history();x.maps[0].isPro=false;
  assert.throws(()=>summarizeHistory(x,1,digest),/invalid_history_map/);
  const y=history();y.identities.push({...y.identities[0],playerId:'999'});
  assert.throws(()=>summarizeHistory(y,1,digest),/conflicting_history_identity/);
  const z=history();z.maps[0].teamB[0]=z.maps[0].teamA[0];
  assert.throws(()=>summarizeHistory(z,1,digest),/unverified_history_lineup/);
});
test('even a known series must stay out of an unregistered draft',()=>{
  assert.doesNotThrow(()=>assertDraft(draft()));
  assert.throws(()=>assertDraft({...draft(),slots:[{fixtureId:'100'}]}),/real_slots_forbidden/);
  assert.throws(()=>assertDraft({...draft(),registeredAt:cutoff}),/real_registration_forbidden/);
  assert.throws(()=>assertDraft({...draft(),forecastAllowed:true}),/draft_only_forbidden_flags/);
  assert.throws(()=>assertDraft({...draft(),runtimeExecutable:true}),/runtime_not_bundled/);
});
test('validates external digest before reading any referenced files',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'bo3-prereg-test-'));
  const manifest=join(dir,'manifest.json');
  const bytes=JSON.stringify({...draft(),files:[]});
  await writeFile(manifest,bytes);
  t.after(async()=>{ await unlink(manifest); await rmdir(dir); });
  await assert.rejects(verifyBundle(dir,'wrong'),/external_manifest_sha_required/);
  await assert.rejects(verifyBundle(dir,digest),/manifest_sha_mismatch/);
  await assert.rejects(verifyBundle(dir,sha256(bytes)),/unexpected_file_inventory/);
});
