import test from 'node:test';
import assert from 'node:assert/strict';
import {bracketDisclosure,finalistHoldIds} from '../../tools/research/review-bo3-2022-schedule.mjs';

const final={node:9,type:3,parents:[6,8],win:0,loss:0};
const upper={node:6,type:2,win:9,loss:8};
const lower={node:7,type:2,win:8,loss:0};

test('only an elimination or a direct final berth can force a known finalist outcome',()=>{
  assert.equal(bracketDisclosure(lower,final,1),'ELIMINATION_BEFORE_KNOWN_FINAL');
  assert.equal(bracketDisclosure(upper,final,1),'ONLY_ONE_PARTICIPANT_IN_KNOWN_FINAL');
  assert.equal(bracketDisclosure(upper,final,2),'SCOPE_REVIEW');
  assert.equal(bracketDisclosure({...upper,win:7},final,1),'SCOPE_REVIEW');
  assert.equal(bracketDisclosure(undefined,undefined,0),null);
});
test('inconsistent exit path or final membership is held for review',()=>{
  assert.throws(()=>bracketDisclosure({...upper,node:5},final,1),/reciprocal/);
  assert.throws(()=>bracketDisclosure(lower,final,2),/Both finalists/);
});
test('scope is anchored to two numeric identities on the same completed BO5',()=>{
  const f={opponents:[{id:3,name:'First'},{id:8,name:'Second'}],format:5,status:'finished',forfeit:false};
  const names=['Second','First'];
  assert.deepEqual(finalistHoldIds([f],names),new Set([3,8]));
  assert.throws(()=>finalistHoldIds([f,f],names));
  assert.throws(()=>finalistHoldIds([{...f,format:3}],names));
  assert.throws(()=>finalistHoldIds([{...f,status:'canceled'}],names));
  assert.throws(()=>finalistHoldIds([f],['First','Other']));
  assert.deepEqual(finalistHoldIds([f],null),new Set());
});
