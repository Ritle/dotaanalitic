import assert from 'node:assert/strict';
import {test} from 'node:test';
import {confirmPrior} from '../../tools/research/bo3-early-pair-history.mjs';

const scope={target:'99',league:'10',maps:['11','12']};
const left=['1','2','3','4','5'],right=['6','7','8','9','10'];
const target={id:'99',league:'20',eligibleHistorySeries:0,keys:[left,right].map(side=>side.toSorted().join('/')),cutoff:'15000000'};
function evidence() {
  const fixture=scope.maps.map((id,index)=>{
    const start=String((10+index*2)*1000000);
    const end=String((11+index*2)*1000000);
    return {map:{matchId:id,startedAtUs:start,completedAtUs:end,seriesKey:'opendota:1',isPro:true,teamAWon:!!index,
      teamA:(index?left:right).map(accountId=>({accountId})),teamB:(index?right:left).map(accountId=>({accountId}))},
      meta:{matchId:id,leagueId:'10',radiantProviderTeamId:index?'101':'102',direProviderTeamId:index?'102':'101'}};
  });
  const node={node_id:2,node_group_id:1,series_id:1,team_id_1:101,team_id_2:102,team_1_wins:2,team_2_wins:0,
    node_type:2,has_started:true,is_completed:true,matches:scope.maps.map(match_id=>({match_id,duration:1,winning_team_id:101}))};
  const raw={info:{league_id:10,name:'synthetic'},node_groups:[{nodes:[],node_groups:[{nodes:[node]}]}],
    series_infos:[{series_id:1,series_type:1,team_id_1:102,team_id_2:101,start_time:10,match_ids:[...scope.maps]}]};
  return {raw,node,maps:new Map(fixture.map(f=>[f.map.matchId,f.map])),meta:new Map(fixture.map(f=>[f.meta.matchId,f.meta]))};
}

test('links the whole terminal BO3 and attributes both wins despite a side switch',()=>{
  const {raw,maps,meta}=evidence();
  const result=confirmPrior(scope,target,raw,maps,meta);
  assert.deepEqual(result.series.wins,[2,0]);
  assert.equal(result.targetSideWon,'A');
  assert.equal(result.series.end,'13000000');
});

test('rejects a missing map, bracket outcome disagreement, a substitute, and completion at cutoff',()=>{
  const {raw,node,maps,meta}=evidence();
  assert.throws(()=>confirmPrior(scope,{...target,cutoff:'13000000'},raw,maps,meta),/before target/);
  node.matches[1].winning_team_id=102;
  assert.throws(()=>confirmPrior(scope,target,raw,maps,meta));
  node.matches[1].winning_team_id=101;
  maps.get('12').teamA[0].accountId='100';
  assert.throws(()=>confirmPrior(scope,target,raw,maps,meta),/roster change/);
  raw.series_infos[0].match_ids.push('13');
  assert.throws(()=>confirmPrior(scope,target,raw,maps,meta),/full series map list/);
});
