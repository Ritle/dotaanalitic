import test from 'node:test';
import assert from 'node:assert/strict';
import {runStageSyncTrial} from './run-stage-sync-trial.mjs';

test('reject operational, duplicate or malformed databases before opening a socket',async()=>{
 const copy='prep_trial_1234567890abcdef';
 for(const name of ['dota_operations_stage','dota_registry',copy,copy+'?host=localhost',undefined]){
  await assert.rejects(runStageSyncTrial(name,copy,{}),/wrong_trial/);
  await assert.rejects(runStageSyncTrial(copy,name,{}),/wrong_trial/);
 }
});
