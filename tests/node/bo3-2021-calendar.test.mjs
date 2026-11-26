import test from 'node:test';
import assert from 'node:assert/strict';
import {membership} from '../../tools/research/review-bo3-2021-calendar.mjs';

const maps = ['101','102'].map(match_id => ({match_id,series_id:'12',series_type:1}));
const info = {seriesId:'12',type:1,maps:['102','101']};
const node = {...info,type:2,started:true,completed:true};

test('an identical series list supports both maps, while the bracket has to confirm the series separately', () => {
  assert.equal(membership(maps,{nodes:[node],infos:[info]}),'verified_node');
  assert.equal(membership(maps,{nodes:[],infos:[info]}),'series_list_only');
  assert.equal(membership(maps,{nodes:[{...node,completed:false}],infos:[info]}),'unresolved');
});

test('conflicting native IDs, incomplete map sets and ambiguous lists cannot support membership', () => {
  for (const mismatch of [{...info,seriesId:'13'},{...info,maps:['101','103']},{...info,type:2}]) {
    assert.equal(membership(maps,{nodes:[],infos:[mismatch]}),'unresolved');
  }
  assert.equal(membership(maps,{nodes:[],infos:[info,info]}),'unresolved');
  assert.equal(membership([maps[0],maps[0]],{nodes:[node],infos:[info]}),'unresolved');
  assert.equal(membership(maps,{nodes:[{...node,seriesId:'13'}],infos:[{...info,seriesId:'13'}]}),'unresolved');
});
