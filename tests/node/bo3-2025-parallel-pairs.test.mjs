import assert from 'node:assert/strict';
import test from 'node:test';
import {refinePairs} from '../../tools/research/bind-2025-bo3-meetings.mjs';

const meetings = [{meetingId:'7',stage:4,candidates:['1','2']},{meetingId:'8',stage:4,candidates:['2']}];
const opponents = [{id:7,stage:4,teams:['AAA','BBB']}];
const maps = ['1','1','2','2'].map((series_id,i) => ({series_id,match_id:String(11+i)}));
const teams = maps.map((m,i) => ({...m,radiant_name:['aaa','bbb','aaa','ccc'][i],dire_name:['bbb','aaa','ccc','aaa'][i]}));

test('requires both team names on every map of a time-compatible series, allowing reversed sides', () => {
  const rows = refinePairs(meetings,opponents,teams,maps);
  assert.deepEqual(rows.map(m => m.candidates),[['1'],['2']]);
  assert.deepEqual(refinePairs(meetings,[],teams,maps),meetings);
  assert.deepEqual(refinePairs(meetings,[{...opponents[0],teams:['AAA','BB']}],teams,maps)[0].candidates,[]);
});

test('missing, duplicate, inconsistent or wrong-stage witnesses cannot break a tie', () => {
  assert.throws(() => refinePairs(meetings,opponents,teams.slice(1),maps));
  assert.throws(() => refinePairs(meetings,opponents,[...teams,teams[0]],maps));
  assert.throws(() => refinePairs(meetings,opponents,[{...teams[0],dire_name:'CCC'},...teams.slice(1)],maps));
  assert.throws(() => refinePairs(meetings,[{...opponents[0],stage:5}],teams,maps));
});
