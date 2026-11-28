import assert from 'node:assert/strict';
import test from 'node:test';
import {classify,feederOutcome,checkTime} from '../../tools/research/bo5-finalist-routes.mjs';

const node=(id,extra={})=>({node_id:id,node_group_id:1,series_id:id,winning_node_id:0,losing_node_id:0,
  incoming_node_id_1:0,incoming_node_id_2:0,...extra});
const group=(id,nodes,extra={})=>({node_group_id:id,name:'Playoffs',node_group_type:6,
  advancing_node_group_id:0,incoming_node_group_ids:[],node_groups:[],nodes,...extra});
const upper=node(1,{winning_node_id:3,losing_node_id:2});
const lower=node(2,{winning_node_id:3,incoming_node_id_2:1});
const final=node(3,{incoming_node_id_1:2,incoming_node_id_2:1});

test('orientation follows the upper loser edge, independent of slot or target result',()=>{
  const result=classify({node_groups:[group(1,[upper,lower,final])]},'3');
  assert.deepEqual(result.feeders.map(([n,r])=>[n.node_id,r]),[[1,'upper'],[2,'lower']]);
  const bad=classify({node_groups:[group(1,[upper,{...lower,winning_node_id:0},final])]},'3');
  assert.equal(bad.kind,'unknown');
  assert.equal(classify({node_groups:[]},'3').kind,'unknown');
});
test('named group transfers, single elimination, and earlier BO5 rounds are distinct',()=>{
  const groups=['UB','LB'].map((s,i)=>group(i+1,[node(i+1,{node_group_id:i+1})],
    {name:s+' 3.1',advancing_node_group_id:3,advancing_team_count:1}));
  groups.push(group(3,[node(3,{node_group_id:3})],{name:'Grand Final',incoming_node_group_ids:[1,2]}));
  assert.equal(classify({node_groups:groups},'3').reason,'named_advancing_groups');
  const pure=group(1,[{...upper,losing_node_id:0},lower,final],{node_group_type:4});
  assert.equal(classify({node_groups:[pure]},'3').kind,'other_format');
  groups[0].name='Quarter Final #1';
  assert.equal(classify({node_groups:groups},'1').kind,'non_final');
  assert.equal(classify({node_groups:groups},'3').kind,'unknown');
});
test('verified clincher, positive durations and strict completion before cutoff',()=>{
  const n={is_completed:true,has_started:true,series_id:1,team_id_1:12,team_id_2:34,team_1_wins:0,team_2_wins:2,
    matches:[4,5].map(id=>({match_id:String(id),winning_team_id:34,duration:60}))};
  const info={...n,start_time:100,series_type:1,match_ids:['4','5']};
  assert.equal(feederOutcome(n,info).winner,'34');
  assert.throws(()=>feederOutcome(n,{...info,match_ids:['5','4']}));
  assert.throws(()=>feederOutcome({...n,team_1_wins:1},info));
  assert.equal(checkTime({end:200},100,200).status,'not_strictly_before');
  assert.equal(checkTime({end:200},100,201).status,'verified');
  assert.deepEqual(checkTime({end:null},100,201),{status:'end_unknown',endedAt:null});
});
