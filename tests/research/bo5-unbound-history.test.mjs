import assert from 'node:assert/strict';
import test from 'node:test';
import {checkMembership,classify,leagueProjection} from '../../tools/research/bo5-unbound-history.mjs';

const scope={controls:['10'],accounts:['1','2'],cutoff:1704067300};
const control={id:'10',league:'8',series:'20',start_time:1704067200,duration:10,total:2,lobby_type:1,
  tier:'professional',accounts:['1','2']};
const candidate={...control,id:'11',series:null,accounts:['2']};
test('distinguishes a real empty search from a missing account, incomplete page or late map',()=>{
  assert.deepEqual(classify([{...control,total:1}],scope),[]);
  assert.throws(()=>classify([],scope));
  assert.throws(()=>classify([{...control,total:1,accounts:['1']}],scope));
  assert.throws(()=>classify([control],scope));
  assert.throws(()=>classify([control,{...candidate,duration:100}],scope));
  for(const series of [null,'0','-1']) {
    assert.deepEqual(classify([control,{...candidate,series}],scope),[{...candidate,series}]);
  }
});

test('a held sibling in any matching Valve node excludes the map even with no provider series number',()=>{
  const raw={info:{league_id:8},node_groups:[{node_groups:[{nodes:[
    {node_id:1,matches:[{match_id:11},{match_id:12}],is_completed:true},
    {node_id:2,matches:[{match_id:13},{match_id:14}]}]}]}],series_infos:[]};
  const projection=leagueProjection(raw,'8');
  const review=checkMembership(candidate,projection,{mapIds:['12','13'],openDotaSeriesIds:[]});
  assert.deepEqual(review.mapIds,['11','12']);
  assert.deepEqual(review.heldMaps,['12']);
  assert.equal(review.status,'excluded');
  assert.throws(()=>leagueProjection({info:{league_id:8}},'8'));
  assert.throws(()=>leagueProjection({...raw,node_groups:[]},'8'));
});

test('an unlisted map remains excluded by its own ID, while absence alone cannot clear another map',()=>{
  const projection={league:'8',groups:[]};
  const empty={mapIds:[],openDotaSeriesIds:[]};
  assert.equal(checkMembership(candidate,projection,empty).status,'requires_further_verification');
  assert.equal(checkMembership(candidate,projection,{...empty,mapIds:['11']}).status,'excluded');
  projection.groups.push({id:'21',source:'series',maps:['11']});
  assert.equal(checkMembership(candidate,projection,{...empty,openDotaSeriesIds:['21']}).status,'excluded');
});
