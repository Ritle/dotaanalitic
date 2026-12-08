import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRoutes,impact} from '../../tools/research/arlington-candidate-disclosure.mjs';

const f={opponents:[{id:1},{id:2}],endAt:'2022-08-10T12:00:00Z'};
const children=new Map([['9',{opponents:[{id:3},{id:1}],beginAt:'2022-08-11T12:00:00Z'}],
  ['10',{opponents:[{id:3},{id:2}],beginAt:'2022-08-11T13:00:00Z'}]]);
const win={route:'win',child:'9'},loss={route:'loss',child:'10'};
test('one agreed route can identify the winner even if the losing routes conflict',()=>{
  const result=assessRoutes(f,children,[win,{route:'loss',child:'9'}],[win,loss]);
  assert.equal(result.possibleWinningSides,1);assert.deepEqual(result.confirmed,[win]);
  assert.deepEqual(result.differences,[{route:'loss',valveChild:'9',pandaChild:'10'}]);
});
test('missing or disputed routes alone leave both possibilities open',()=>{
  assert.equal(assessRoutes(f,children,[win],[{route:'win',child:'10'}]).possibleWinningSides,2);
  assert.equal(assessRoutes(f,children,[],[loss]).possibleWinningSides,2);
});
test('rejects duplicate routes, unknown children and invalid dates',()=>{
  assert.throws(()=>assessRoutes(f,children,[win,win],[win]));
  assert.throws(()=>assessRoutes(f,children,[{...win,child:'404'}],[win]));
  assert.throws(()=>assessRoutes({...f,endAt:'2022-09-01T00:00:00Z'},children,[win],[win]));
});
test('a repeated exclusion or a previously excluded meeting does not reduce the bound twice',()=>{
  const rows=[{meetingId:'1',possible:true},{meetingId:'2',possible:false},{meetingId:'3',possible:true}];
  assert.deepEqual(impact(rows,['1','2','1']),{denominator:3,previousMaximum:2,removedIds:['1'],maximum:1,required:3,gap:2});
  assert.throws(()=>impact(rows,['4']));
});
