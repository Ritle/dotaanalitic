import assert from 'node:assert/strict';
import {test} from 'node:test';
import {adjustedProbability,wonPriorSeries} from '../../tools/research/bo3-rematch-adjustment.mjs';
import {priorRematches} from '../../tools/research/bo3-rematch-coverage.mjs';

test('preserves the baseline without history and bounds positive and negative shifts',()=>{
  assert.equal(adjustedProbability(0.3,0,0),0.3);
  assert.equal(adjustedProbability(0.4,4,4),0.4+0.05);
  assert.equal(adjustedProbability(0.6,0,4),0.6-0.05);
  assert.equal(adjustedProbability(0.75,1,1),0.75+0.25/9);
  for (const [wins,n] of [[2,1],[0,-1],[0,0.5]]) assert.throws(()=>adjustedProbability(0.3,wins,n));
});

test('credits the winning five across reversed sides strictly before cutoff',()=>{
  const early={id:'10',keys:['fiveB','fiveA'],teams:['oldB','oldA'],winner:'oldA',end:'99',league:'2'};
  const target={id:'20',keys:['fiveA','fiveB'],cutoff:'100'};
  const eligible=priorRematches(target,[early,{...early,id:'11',end:'100'},{...early,id:'12',league:'1'}],new Set(['1']));
  assert.deepEqual(eligible,['10']);
  assert.equal(wonPriorSeries(target.keys[0],early),true);
  assert.equal(wonPriorSeries(target.keys[1],early),false);
  assert.throws(()=>wonPriorSeries('thirdFive',early));
  assert(Math.abs(adjustedProbability(.6,1,1)+adjustedProbability(.4,0,1)-1)<1e-14);
});
