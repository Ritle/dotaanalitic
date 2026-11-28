import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectMaps} from '../../tools/research/bo5-incomplete-audit.mjs';

const ids=['11','12','13'], when='2026-01-01T00:00:00Z';
const valid=ids.map((id,i)=>({id,series:i===2?'8':'7',league:'5',radiant:'1',dire:'2',radiant_win:true,
  start_time:100+i*100,duration:50,tier:'professional',lobby_type:1}));
const check=(rows,selected=ids,series=['7','8'])=>
  inspectMaps(selected,new Map(rows.map(r=>[r.id,r])),series,'5',['1','2'],when);

test('accepts an explicitly bound pair of fragments with a complete chronological BO5',()=>{
  const result=check(valid);
  assert.equal(result.status,'verified_maps_and_score');
  assert.deepEqual(result.score,{'1':3,'2':0});
  assert.equal(check(valid,ids,['7']).status,'missing_or_unverified_maps');
});

test('distinguishes a short provider list, missing row, overlap and insufficient score',()=>{
  assert.equal(check(valid,ids.slice(0,2)).status,'insufficient_maps_for_bo5');
  assert.deepEqual(check(valid.slice(0,2)).missing,['13']);
  assert.equal(check([...valid.slice(0,2),{...valid[2],start_time:230}]).status,'overlapping_lobbies');
  assert.equal(check([...valid.slice(0,2),{...valid[2],radiant_win:false}]).status,'unverified_terminal_score');
});
