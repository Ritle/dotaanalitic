import test from 'node:test';
import assert from 'node:assert/strict';
import {confirmTimes} from '../../tools/research/bo5-expanded-brackets.mjs';

const routes=[{series:'2',league:'6',start:10,fragments:['1','2'],maps:['11','12']},
  {series:'3',league:'6',start:40,maps:['13']}];
const clocks=['11','12','13'].map((id,i)=>({id,series:String(i+1),league:'6',start_time:[10,22,40][i],duration:8}));
test('uses both fragments and requires both rounds to finish before the following round',()=>{
  assert.deepEqual(confirmTimes(routes,clocks,49).map(r=>r.end),[30,48]);
  assert.throws(()=>confirmTimes(routes,clocks,48));
  assert.throws(()=>confirmTimes(routes,clocks.slice(1),49));
  assert.throws(()=>confirmTimes(routes,[...clocks,{...clocks[1],id:'14'}],49));
  assert.throws(()=>confirmTimes(routes,[clocks[0],{...clocks[1],duration:18},clocks[2]],49));
});
