import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluate} from '../../tools/research/bo3-temporal-form.mjs';

const clocks={early:{start:'1',end:'50'},later:{start:'60',end:'100'}};
const rows=Array.from({length:6},(_,i)=>({
  id:String(i),edition:'early',cutoff:'10',completed:'30',probability:0.6,x:i<3 ? 0.5 : -0.5,teamAWon:i<4
}));
rows.push({id:'6',edition:'later',cutoff:'75',completed:'85',probability:.51,x:-.8,teamAWon:false});

test('first event is kept separate and changing test labels cannot change either probability',()=>{
  const a=evaluate(rows,clocks);
  const b=evaluate([...rows.slice(0,-1),{...rows.at(-1),teamAWon:true}],clocks);
  assert.deepEqual(a.folds.map(f=>f.trainingIds.length),[0,6]);
  assert.equal(a.withTraining.control.n,1);
  assert.equal(a.folds[0].slope,1);
  assert.equal(a.folds[0].beta,0);
  assert.equal(a.rows.at(-1).withForm,b.rows.at(-1).withForm);
  assert.equal(a.rows.at(-1).control,b.rows.at(-1).control);
  assert.notEqual(a.rows.at(-1).control,a.rows.at(-1).withForm);
  assert.notEqual(a.withTraining.withForm.brier,b.withTraining.withForm.brier);
});

test('an edition ending at or after the opening cannot train that fold, even if all sampled BO3 ended earlier',()=>{
  for (const end of ['60','65']) {
    const result=evaluate(rows,{...clocks,early:{start:'1',end}});
    assert.equal(result.withTraining,null);
    assert.deepEqual(result.folds[1].trainingIds,[]);
  }
  assert.throws(()=>evaluate([...rows,rows[0]],clocks));
  assert.throws(()=>evaluate([{...rows[0],completed:'60'}],clocks));
});

test('swapping both team labels mirrors predictions and flat form reproduces calibrated Elo',()=>{
  const a=evaluate(rows,clocks);
  const b=evaluate(rows.map(r=>({...r,probability:1-r.probability,x:-r.x,teamAWon:!r.teamAWon})),clocks);
  const c=evaluate(rows.map(r=>({...r,x:0})),clocks);
  assert(Math.abs(a.rows.at(-1).withForm+b.rows.at(-1).withForm-1)<1e-12);
  assert.deepEqual(c.withTraining.control,c.withTraining.withForm);
  assert.equal(c.folds[1].beta,0);
});
