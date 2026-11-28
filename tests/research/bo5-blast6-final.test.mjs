import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreSeries} from '../../tools/research/bo5-blast6-final.mjs';

const ts=s=>new Date(s*1000).toISOString();
const maps=['10','20','10','10'].map((winner,i)=>({id:String(i+1),winner,startedAt:ts(60*i),endedAt:ts(60*i+30)}));

test('counts the terminal 3–1 score with one observation per nonoverlapping map',()=>{
  assert.deepEqual(scoreSeries(maps,['10','20']),{'10':3,'20':1});
  assert.throws(()=>scoreSeries(maps.slice(0,3),['10','20']),/incomplete/);
  assert.throws(()=>scoreSeries([...maps,{id:'5',winner:'20',startedAt:ts(240),endedAt:ts(270)}],['10','20']),/outcome/);
});

test('rejects overlap, duplicate ids and a winner outside the final',()=>{
  assert.throws(()=>scoreSeries([maps[0],{...maps[1],startedAt:ts(10)},...maps.slice(2)],['10','20']),/chronology/);
  assert.throws(()=>scoreSeries([maps[0],maps[0],...maps.slice(2)],['10','20']));
  assert.throws(()=>scoreSeries([{...maps[0],winner:'30'},...maps.slice(1)],['10','20']),/outcome/);
});
