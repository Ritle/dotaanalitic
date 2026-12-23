import test from 'node:test';
import assert from 'node:assert/strict';
import {runStageSyncTrial} from './run-stage-sync-trial.mjs';
import {assertStageResult} from './stage-sync-trial.mjs';

test('reject operational, duplicate or malformed databases before opening a socket',async()=>{
 const copy='prep_trial_1234567890abcdef';
 for(const name of ['dota_operations_stage','dota_registry',copy,copy+'?host=localhost',undefined]){
  await assert.rejects(runStageSyncTrial(name,copy,{}),/wrong_trial/);
  await assert.rejects(runStageSyncTrial(copy,name,{}),/wrong_trial/);
 }
});

test('operator result must identify the exact stage save and the current worker outcome',()=>{
 const scope={tournamentId:'901',providerTeamId:'701'},key='a'.repeat(64);
 const expected={status:'review',reasons:['identity_unverified']};
 const row={...scope,...expected,checked:new Date(),changed:false,failure:null,stageCheck:key};
 const check=rows=>assertStageResult(rows,scope,key,expected);
 check([{...row,tournamentId:'902'},row]);
 for(const change of [{tournamentId:'902'},{providerTeamId:'702'},{changed:true},{checked:null},
    {failure:'interrupted'},{stageCheck:null},{stageCheck:'b'.repeat(64)},{status:'ready'},{reasons:[]}]){
  assert.throws(()=>check([{...row,...change}]),{code:'ERR_ASSERTION'});
 }
 assert.throws(()=>check([row,row]),{code:'ERR_ASSERTION'});
});
