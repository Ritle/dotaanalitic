import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveParallel} from '../../tools/research/reconcile-ewc25-schedule.mjs';

const review = {meetings:['11','12'].map(meetingId => ({meetingId,stage:5,candidates:['1','2']}))};
const opponents = [{id:11,stage:5,teams:['A','B']},{id:12,stage:5,teams:['C','D Esports']}];
const mapTeams = ['1','2'].flatMap(series_id => [1,2].map(n => ({
  series_id,match_id:series_id+n,radiant_name:series_id==='1'?'A':'C',dire_name:series_id==='1'?'B':'D'
})));
const inventory = {mapIds:[],pandaScoreMeetingIds:['12'],openDotaSeriesIds:['1']};

test('requires a separate exact-pair claim before resolving the alternative by one opponent', () => {
  const rows = resolveParallel(review,opponents,mapTeams,mapTeams,inventory);
  assert.deepEqual(rows.map(m => [m.seriesId,m.directHit,m.binding]),[
    ['1',true,'intervals_and_both_opponents'],['2',true,'other_series_claimed_and_one_opponent']
  ]);
  const noExactPair = [{...opponents[0],teams:['A','B Esports']},opponents[1]];
  assert.throws(() => resolveParallel(review,noExactPair,mapTeams,mapTeams,inventory),/ambiguous native series/);
});

test('withholds the remaining series if the second meeting has no matching opponent', () => {
  const wrongPair = [opponents[0],{...opponents[1],teams:['X','Y']}];
  assert.throws(() => resolveParallel(review,wrongPair,mapTeams,mapTeams,inventory),/corroborating opponent/);
});
