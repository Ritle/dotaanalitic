import assert from 'node:assert/strict';
import test from 'node:test';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {joinComparison} from '../../tools/research/bo3-four-rematch-comparison.mjs';

const sides=[['1','2','3','4','5'],['6','7','8','9','10']].map(side=>side.map(accountId=>({accountId})));
const scenario={id:'101',league:'10',cutoff:'5000',firstMap:'201',sides,difference:-100};
const target={id:'101',league:'10',cutoff:'5000',firstMap:'201',keys:['1/2/3/4/5','10/6/7/8/9'],probabilityA:eloLink(-100)};
const score={id:'101',edition:'10',difference:-100,teamAWon:false};
const binding={target:'101',cutoff:'5000',league:'9',series:'99',end:'4999',bestOf:3};
const run=(opts={})=>joinComparison(opts.targets??[target],opts.scenarios??[scenario],opts.scores??[score],opts.bindings??[binding]);

test('joins the frozen team-A probability with its series winner and deduplicates prior meetings',()=>{
  const [row]=run({bindings:[binding,binding]});
  assert.equal(row.winner,'B');
  assert.equal(row.control,target.probabilityA);
  assert.deepEqual(row.prior,['9/99']);
  assert.deepEqual(run({bindings:[]})[0].prior,[]);
});

test('rejects reversed sides, a different probability and ambiguous outcome joins',()=>{
  assert.throws(()=>run({scenarios:[{...scenario,sides:sides.toReversed()}]}));
  assert.throws(()=>run({targets:[{...target,probabilityA:1-target.probabilityA}]}));
  assert.throws(()=>run({scores:[score,score]}));
  assert.throws(()=>run({scores:[]}));
  assert.throws(()=>run({scores:[{...score,teamAWon:null}]}));
});

test('rejects a changed target or history cutoff, a target edition and a BO2',()=>{
  assert.throws(()=>run({scenarios:[{...scenario,cutoff:'5001'}]}));
  for (const changes of [{cutoff:'5001'},{end:'5000'},{end:'5001'},{league:'10'},{bestOf:2}]) {
    assert.throws(()=>run({bindings:[{...binding,...changes}]}));
  }
});
