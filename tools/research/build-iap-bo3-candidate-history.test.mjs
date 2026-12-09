import assert from 'node:assert/strict';
import test from 'node:test';
import {extendTrialIdentities} from './build-iap-bo3-candidate-history.mjs';

const cutoff = BigInt(Date.parse('2026-01-02T00:00:00.000Z'))*1000n;
function evidence(playerId,externalAccountId,observationId) {
  return {playerId,externalAccountId,observationId,provider:'opendota',status:'verified',
    eventAt:null,knownAt:'2026-01-01T00:00:00.000Z',fetchedAt:'2026-01-01T00:00:00.000Z',
    source:'synthetic-test',evidenceRef:'synthetic-test-proof'};
}

test('preserves frozen bindings despite reused numeric IDs across databases',()=>{
  const parent = [evidence('625','1111','proof:630')];
  const trial = [evidence('625','2222','proof:630'),evidence('625','2222','proof:631')];
  const result = extendTrialIdentities(parent,trial,['2222'],'synthetic',cutoff);
  assert.deepEqual(result.identities.slice(0,1),parent);
  assert.deepEqual([...result.owners],[['1111','625'],['2222','626']]);
  assert.deepEqual(result.references,[{accountId:'2222',trialPlayerId:'625',candidatePlayerId:'626',
    sourceObservationIds:['proof:630','proof:631'],candidateObservationIds:['trial:synthetic:proof:630','trial:synthetic:proof:631']}]);
});

test('refuses to overwrite a previously observed Steam32',()=>{
  const parent = [evidence('625','1111','proof:630')];
  assert.throws(()=>extendTrialIdentities(parent,[evidence('900','1111','proof:631')],['1111'],'synthetic',cutoff),
    /Steam32 already exists/);
});

test('requires a separate decision when two trial accounts point to one player',()=>{
  const trial = [evidence('625','1111','proof:630'),evidence('625','2222','proof:631')];
  assert.throws(()=>extendTrialIdentities([],trial,['1111','2222'],'synthetic',cutoff),/same player/);
});

test('requires the identity evidence to predate the cutoff',()=>{
  const late = {...evidence('625','1111','proof:630'),fetchedAt:'2026-01-02T00:00:00.000Z'};
  assert.throws(()=>extendTrialIdentities([],[late],['1111'],'synthetic',cutoff));
});

test('joins a retained Steam32 across database IDs without duplicating its evidence',()=>{
  const parent = [evidence('500','1111','proof:501')];
  const trial = [evidence('600','1111','proof:601'),evidence('500','2222','proof:501')];
  const result = extendTrialIdentities(parent,trial,['2222'],'synthetic',cutoff,['1111']);
  assert.equal(result.identities.length,2);
  assert.deepEqual(result.identities[0],parent[0]);
  assert.deepEqual([...result.owners],[['1111','500'],['2222','501']]);
  assert.deepEqual(result.references[1],{accountId:'1111',trialPlayerId:'600',candidatePlayerId:'500',
    sourceObservationIds:['proof:601'],candidateObservationIds:['proof:501']});
});

test('rejects retaining an account without a verified parent or assigning it twice',()=>{
  const trial = [evidence('600','1111','proof:601')];
  assert.throws(()=>extendTrialIdentities([],trial,[],'synthetic',cutoff,['1111']),/no verified parent identity/);
  assert.throws(()=>extendTrialIdentities([],trial,['1111'],'synthetic',cutoff,['1111']));
});
