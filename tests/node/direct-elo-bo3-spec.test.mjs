import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {scoreDirectEloBO3,specification} from '../../tools/research/direct-elo-bo3-spec.mjs';

const ready = difference=>({status:'ready',features:{eloDifference:difference}});
test('the direct BO3 candidate preserves Elo and compares the same side with independent-map BO3',()=>{
  for(const [difference,expected] of [[-400,1/11],[0,0.5],[400,10/11]]) {
    const {directElo,iidBO3,constant}=scoreDirectEloBO3(3,ready(difference));
    assert(Math.abs(directElo-expected)<1e-14);
    assert(Math.abs(iidBO3-(expected**2+2*expected**2*(1-expected)))<1e-14);
    assert.equal(constant,0.5);
    assert(Math.abs(scoreDirectEloBO3(3,ready(-difference)).directElo+directElo-1)<1e-14);
  }
});
test('missing history has no scores for any comparator and other series formats are outside scope',()=>{
  assert.equal(scoreDirectEloBO3(3,{status:'unavailable',features:null,reasons:['INSUFFICIENT_PLAYER_HISTORY']}),null);
  for(const bestOf of [1,2,5]) assert.throws(()=>scoreDirectEloBO3(bestOf,ready(0)),/BO3 required/);
  assert.throws(()=>scoreDirectEloBO3(3,ready(NaN)));
  assert.throws(()=>scoreDirectEloBO3(3,{status:'unavailable',features:null,reasons:[]}));
});
test('frozen report reproduces the scope and strict comparator thresholds before any registration',async()=>{
  const spec=await specification();
  const url=new URL('../../docs/evidence/s3-09-direct-elo-bo3-spec.json',import.meta.url);
  assert.equal(await readFile(url,'utf8'),JSON.stringify(spec,null,2)+'\n');
  assert.equal(spec.scope.completedBefore,'2026-11-23T12:42:00.000Z');
  assert.equal(spec.scope.excludedDevelopmentEditionIds.length,7);
  assert.equal(spec.registration.editionIds,null);
  assert.equal(spec.activationAllowed,false);
  assert.equal(spec.evaluation.minimumSeriesPerFormat,100);
  assert.equal(spec.evaluation.minimumEventsPerFormat,2);
  assert.equal(spec.evaluation.minimumCoverage,0.8);
  const {constant,iidBO3}=spec.evaluation.pairedUpper95;
  assert.deepEqual([constant.operator,constant.threshold,iidBO3.operator,iidBO3.threshold],['<',0,'<=',0.01]);
});
