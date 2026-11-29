import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compareToElo} from '../../tools/research/bo5-favorite-changes.mjs';

test('counts fixes and new errors on each method’s own paired sample', () => {
  const result = compareToElo([
    {series:'1',winner:'upper',eloPick:'lower',formPick:'upper',fivePick:null,bracketPick:'upper'},
    {series:'2',winner:'lower',eloPick:'lower',formPick:'upper',fivePick:'lower',bracketPick:null},
    {series:'3',winner:'lower',eloPick:null,formPick:'upper',fivePick:'lower',bracketPick:'lower'},
    {series:'4',winner:'upper',eloPick:'upper',formPick:'upper',fivePick:'lower',bracketPick:'upper'}
  ]);
  assert.deepEqual(result.paired.formPick,{n:3,elo:2,alternative:2,fixed:['1'],introduced:['2']});
  assert.deepEqual(result.paired.fivePick,{n:2,elo:2,alternative:1,fixed:[],introduced:['4']});
  assert.deepEqual(result.paired.bracketPick,{n:2,elo:1,alternative:2,fixed:['1'],introduced:[]});
  assert.equal(result.common.n,1);
  assert.deepEqual(result.common.scores.fivePick,{picks:1,correct:0});
});
