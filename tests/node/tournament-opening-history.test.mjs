import assert from 'node:assert/strict';
import test from 'node:test';
import {completeHistory,openingTargets,singapore} from '../../tools/research/tournament-opening-history.mjs';

// Synthetic schedule with a swapped map order and one unbound meeting.
const scope={...singapore,played:2,selected:1};
const edition={editionId:scope.league,played:2,rows:[
  {meetingId:'11',seriesId:'15',mapIds:['21','20'],status:'metadata_candidate'},
  {meetingId:'12',seriesId:null,mapIds:[],status:'membership_pending'}
]};
const panel={historical:[edition]};
const map={series_id:'15',leagueid:12906,series_type:1,start_time:'1600000000',duration:10,
  radiant_team_id:9,dire_team_id:7};
const maps=[{...map,match_id:'20'},{...map,match_id:'21',start_time:'1600000011',radiant_team_id:7,dire_team_id:9}];
const schedule=rows=>({maps:{rows}});

test('preserves the full edition count and binds the first map before the side swap',()=>{
  assert.deepEqual(openingTargets(panel,schedule(maps),scope),[
    {meetingId:'11',seriesId:'15',mapId:'20',start:1600000000,radiant:'9',dire:'7'}]);
  assert.throws(()=>openingTargets(panel,schedule(maps),{...scope,played:1}));
});

test('rejects a map from another edition, an incomplete list and overlapping siblings',()=>{
  for (const second of [{...maps[1],leagueid:12548},{...maps[1],start_time:'1600000009'},undefined]) {
    assert.throws(()=>openingTargets(panel,schedule([maps[0],second].filter(Boolean)),scope));
  }
});

test('both reviewed calendars are excluded from Singapore history, including a single sibling',()=>{
  const m={series_type:1,lobby_type:1,tier:'professional',has_result:true,start_time:1600000000,leagueid:888};
  assert(completeHistory([m,m],singapore));
  for (const id of [11517,12245,12436,12548,12906,12964,13228,13404,13503,13256]) {
    assert(!completeHistory([m,{...m,leagueid:id}],singapore));
  }
});
