import assert from 'node:assert/strict';
import test from 'node:test';
import {bindSplitMeeting} from '../../tools/research/reconcile-clavision25-schedule.mjs';

const iso = seconds => new Date(seconds*1000).toISOString();
const maps = [1000,1200].map((start_time,i) => ({
  start_time,duration:50,series_type:1,series_id:String(i+1),match_id:String(11+i)
}));
const teams = maps.map(map => ({...map,radiant_name:'Alpha',dire_name:'B'}));
const meeting = {id:123,stage:1,format:3,status:'finished',forfeit:false,beginAt:iso(1000),endAt:iso(1300),
  games:maps.map((map,i) => ({position:i+1,status:'finished',forfeit:false,nativeId:null,
    beginAt:iso(map.start_time),endAt:iso(map.start_time+60)}))};
const opponent = {id:123,stage:1,teams:['Alpha','Bravo']};
const inventory = {mapIds:['12'],openDotaSeriesIds:[],pandaScoreMeetingIds:[]};

test('preserves both native fragments and counts the meeting once', () => {
  const row = bindSplitMeeting(meeting,opponent,teams,maps,inventory);
  assert.deepEqual(row.seriesIds,['1','2']);
  assert.deepEqual(row.mapIds,['11','12']);
  assert.deepEqual(row.hits.maps,['12']);
  assert.equal(row.directHit,true);
});

test('rejects missing evidence and simultaneous maps with the same opponent', () => {
  assert.throws(() => bindSplitMeeting(meeting,opponent,teams.slice(1),maps,inventory),/Missing or duplicate/);
  const parallel = {...maps[0],match_id:'99'};
  assert.throws(() => bindSplitMeeting(meeting,opponent,[...teams,{...teams[0],match_id:'99'}],
    [...maps,parallel],inventory),/Expected one time-compatible map/);
});
