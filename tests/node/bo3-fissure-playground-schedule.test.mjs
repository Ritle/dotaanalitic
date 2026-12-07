import assert from 'node:assert/strict';
import test from 'node:test';
import {bindCompleteSchedule} from '../../tools/research/reconcile-fissure-playground-schedule.mjs';

function fixture() {
  const review = {meetings:[
    {meetingId:'11',stage:5,candidates:['1','2']},
    {meetingId:'12',stage:5,candidates:['2']}
  ]};
  const opponents = [{id:11,stage:5,teams:['A','B']},{id:12,stage:5,teams:['C','D Esports']}];
  const maps = [
    {match_id:'41',series_id:'1'}, {match_id:'42',series_id:'1'},
    {match_id:'51',series_id:'2'}, {match_id:'52',series_id:'2'}
  ];
  const mapTeams = maps.map((m,i) => ({...m,
    radiant_name:['B','A','C','D'][i], dire_name:['A','B','D','C'][i]}));
  const inventory = {mapIds:['51'],openDotaSeriesIds:[],pandaScoreMeetingIds:['11']};
  return {review,opponents,mapTeams,maps,inventory};
}

test('parallel opponent pairs disambiguate a competing claim before checking the singleton', () => {
  const {review,opponents,mapTeams,maps,inventory} = fixture();
  const rows = bindCompleteSchedule(review,opponents,mapTeams,maps,inventory);
  assert.deepEqual(rows.map(m => m.seriesId),['1','2']);
  assert.deepEqual(rows.map(m => m.hits),[
    {meeting:true,series:false,maps:[]}, {meeting:false,series:false,maps:['51']}
  ]);
});

test('refuses duplicate series and a singleton with contradictory opponent evidence', () => {
  const {review,opponents,mapTeams,maps,inventory} = fixture();
  opponents[1].teams = ['X','Y'];
  assert.throws(() => bindCompleteSchedule(review,opponents,mapTeams,maps,inventory), /corroborating opponent/);
  review.meetings[1].candidates = ['1'];
  assert.throws(() => bindCompleteSchedule(review,opponents,mapTeams,maps,inventory), /claimed twice/);
});
