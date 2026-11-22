import assert from 'node:assert/strict';
import test from 'node:test';
import {checkMembership, projectValve} from '../../tools/research/bo3-residual-valve-review.mjs';

const group = {series:'30', maps:['10','11']};
const source = {league:'5', series:[group], nodes:[]};
const sibling = {league:'5', map:'11', series:'30'};
const review = (s, rows) => checkMembership('10', '5', [s], rows).status;

test('a missing target row can be cross-checked by all siblings in the exact native series', () => {
  assert.equal(review(source,[sibling]), 'confirmed');
  assert.equal(review({...source,nodes:[{...group,node:'1'}]},[sibling]), 'confirmed');
  assert.equal(review(source,[]), 'valve_only');
  assert.equal(review({...source,series:[{...group,maps:['10']}]},[]), 'valve_only');
  assert.equal(checkMembership('99',undefined,[source],[sibling]).status, 'not_in_reviewed_valve_data');
});

test('overlapping groups, divergent brackets, league mismatches and out-of-group maps cannot confirm membership', () => {
  assert.equal(review({...source,series:[group,{series:'31',maps:['11']}]},[sibling]), 'conflict');
  assert.equal(review({...source,nodes:[{...group,maps:['11'],node:'2'}]},[sibling]), 'conflict');
  assert.equal(review(source,[{...sibling,series:'31'}]), 'conflict');
  assert.equal(review(source,[{...sibling,league:'6'}]), 'conflict');
  assert.equal(review(source,[sibling,{...sibling,map:'12'}]), 'conflict');
  assert.equal(review({...source,series:[{...group,maps:['10','11','12']}]},[sibling]), 'valve_only');
});

test('the archive projection retains sibling collisions and omits scores', () => {
  const raw = {series_infos:[{series_id:30,match_ids:[10,11]}, {series_id:31,match_ids:[11,12]}, {series_id:32,match_ids:[13]}],
    node_groups:[{nodes:[],node_groups:[{nodes:[{node_id:2,series_id:30, matches:[{match_id:10,winning_team_id:8}]}],node_groups:[]}]}]};
  assert.deepEqual(projectValve(raw,new Set(['10'])), {
    series:[group,{series:'31',maps:['11','12']}],nodes:[{node:'2',series:'30',maps:['10']}]
  });
});
