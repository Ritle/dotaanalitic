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
