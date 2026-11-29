import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluate,fitOffset,switches} from '../../tools/research/bo5-bracket-adjustment.mjs';

test('regularized offset is neutral without residual signal and finite under one-sided outcomes',()=>{
  assert.equal(fitOffset([]),0);
  const even=[{elo:0.5,upperWon:true},{elo:0.5,upperWon:false}];
  assert(Math.abs(fitOffset(even))<1e-12);
  const positive=fitOffset([{elo:0.5,upperWon:true}]);
  const negative=fitOffset([{elo:0.5,upperWon:false}]);
  assert(positive>0 && positive<0.25 && Math.abs(positive+negative)<1e-12);
  assert.throws(()=>fitOffset([{elo:1,upperWon:true}]));
});

test('excludes all rounds of the held tournament when fitting either adjustment',()=>{
  const observations=[
    {series:'1',group:'same',stage:'qualifier',elo:0.5,upperWon:true},
    {series:'2',group:'same',stage:'main',elo:0.7,upperWon:true},
    {series:'3',group:'different',stage:'main',elo:0.6,upperWon:false}
  ];
  const first=evaluate(observations);
  const flipped=evaluate(observations.map(row=>row.group==='same'?{...row,upperWon:!row.upperWon}:row));
  assert.deepEqual(first.folds[0].trainingSeries,['3']);
  assert.deepEqual(first.folds[0].testSeries,['1','2']);
  assert.deepEqual(first.folds[0].offsets,flipped.folds[0].offsets);
  assert.deepEqual(first.rows.slice(0,2).map(row=>row.probabilities),flipped.rows.slice(0,2).map(row=>row.probabilities));
  assert.equal(first.rows[0].probabilities.byStage,0.5);
});

test('counts only a change between distinct favorites and checks its outcome',()=>{
  const rows=[
    {series:'1',upperWon:true,probabilities:{elo:0.49,byStage:0.51}},
    {series:'2',upperWon:true,probabilities:{elo:0.52,byStage:0.49}},
    {series:'3',upperWon:true,probabilities:{elo:0.5,byStage:0.52}},
    {series:'4',upperWon:true,probabilities:{elo:0.48,byStage:0.5}}
  ];
  assert.deepEqual(switches(rows,'byStage').map(r=>[r.series,r.before,r.after,r.correct]),
    [['1','lower','upper',true],['2','upper','lower',false]]);
});
