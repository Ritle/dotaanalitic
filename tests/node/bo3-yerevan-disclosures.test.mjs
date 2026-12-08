import assert from 'node:assert/strict';
import test from 'node:test';
import {possibleWinners} from '../../tools/research/reconcile-yerevan-disclosures.mjs';

const pair=(a,b)=>[{id:a},{id:b}];
const fixture={opponents:pair(11,12),endAt:'2023-09-10T18:00:00Z'};
const edge=(route,a,b)=>({route,child:{opponents:pair(a,b),beginAt:'2023-09-11T09:00:00Z'}});
test('winner and loser routes independently expose a side and agree when combined',()=>{
  const win=edge('win',15,11), loss=edge('loss',12,16);
  for(const successors of [[win],[loss],[loss,win]]) assert.equal(possibleWinners(fixture,successors),1);
});
test('a rematch and a missing successor leave both sides possible',()=>{
  assert.equal(possibleWinners(fixture,[edge('loss',12,11)]),2);
  assert.equal(possibleWinners(fixture,[]),2);
});
test('rejects contradictory routes, unrelated pairs and reversed chronology',()=>{
  assert.throws(()=>possibleWinners(fixture,[edge('win',11,15),edge('loss',11,16)]),/Incompatible/);
  assert.throws(()=>possibleWinners(fixture,[edge('win',14,15)]),/Incompatible/);
  assert.throws(()=>possibleWinners({...fixture,endAt:'2023-09-12T00:00:00Z'},[edge('win',11,15)]),/chronology/);
});
