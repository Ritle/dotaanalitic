import assert from 'node:assert/strict';
import test from 'node:test';
import {compareBracketOnly} from '../../tools/research/bo5-bracket-only.mjs';

const day=n=>'2025-01-'+String(n).padStart(2,'0')+'T00:00:00Z';
const row=(id,start,upperWon,stageTraining,elo=0.8)=>({series:id,group:id,edition:id,stage:'main',
  start:day(start),upperWon,stageTraining,elo,probabilities:{neutral:0.5,elo,byStage:elo}});
const rows=[row('a',1,true,[]),row('b',3,false,['a'],0.3),row('c',5,false,['a','b'])];
const clocks={a:{endedAt:day(2)},b:{endedAt:day(4)},c:{endedAt:null}};

test('prior upper wins determine the branch probability independently of every player rating and target outcome',()=>{
  const report=compareBracketOnly(rows,clocks);
  const p=report.rows[1].probabilities.bracketOnly;
  assert(p>0.5 && p<0.6);
  assert(Math.abs((p-1)+4*Math.log(p/(1-p)))<1e-12);
  const changed=rows.map(r=>({...r,elo:0.05,probabilities:{...r.probabilities,elo:0.05}}));
  changed[1].upperWon=true;
  assert.equal(compareBracketOnly(changed,clocks).rows[1].probabilities.bracketOnly,p);
  assert.equal(report.opposite.byStage.correct,1);
  assert.equal(report.opposite.bracketOnly.correct,0);
});

test('empty and balanced histories are exact ties and stay in the probability metrics',()=>{
  const r=compareBracketOnly(rows,clocks);
  assert.deepEqual(r.rows.map(x=>x.bracketPick),[null,'upper',null]);
  assert.equal(r.all.bracketOnly.n,3);
  assert.equal(r.all.bracketOnly.ties,2);
  assert.equal(r.withHistory.bracketOnly.n,2);
  assert.equal(r.bothPick.byStage.n,1);
});

test('rejects a frozen history containing an unfinished edition or another stage',()=>{
  assert.throws(()=>compareBracketOnly(rows,{...clocks,a:{endedAt:day(3)}}),/cohort mismatch/);
  assert.throws(()=>compareBracketOnly(rows.map(r=>r.series==='a'?{...r,stage:'qualifier'}:r),clocks),/cohort mismatch/);
});
