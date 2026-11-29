import assert from 'node:assert/strict';
import {test} from 'node:test';
import {beforeCutoff,projectPage,reviewMeeting} from '../../tools/research/bo5-prestart-sources.mjs';
import {upcomingBo5Node} from '../../tools/research/bo5-finalist-routes.mjs';
import {sha} from '../../tools/research/bo3-premier-details.mjs';

const scheduled='2026-11-29T14:00:00.000Z';
const early='2026-11-29T13:59:59.999999Z';
const page={id:'7',page:2,fetched:early,recorded:early};
const match={id:'8',name:'Grand Final',scheduled,teams:[{providerTeamId:'1'},{providerTeamId:'2'}]};

test('both source and recording clocks are strictly earlier, including at microsecond precision',()=>{
  assert(beforeCutoff(page,scheduled));
  assert(!beforeCutoff({...page,recorded:scheduled},scheduled));
  assert(!beforeCutoff({...page,fetched:scheduled},scheduled));
  assert(!beforeCutoff(page,null));
});

test('a later known pair can qualify for the scheduled time but be too late for map one',()=>{
  const prior={...page,fetched:'2026-11-29T12:00:00Z',recorded:'2026-11-29T12:00:01Z'};
  const rows=[{page:prior,match:{...match,teams:[]}},{page,match}];
  const r=reviewMeeting('8',rows,'2026-11-29T13:50:00Z');
  assert.equal(r.bothBeforeSchedule,true);
  assert.equal(r.beforeMap,1);
  assert.equal(r.bothBeforeMap,false);
  assert.equal(reviewMeeting('8',rows).bothBeforeMap,null);
});

test('rejects a changed database snapshot before reading any team fields',()=>{
  assert.throws(()=>projectPage({snapshot_text:'{}',snapshot_sha256:sha('other')}),assert.AssertionError);
});

test('selects the upcoming BO5 by its unique terminal node even with no series IDs',()=>{
  const node=(node_id,node_type,winning_node_id,losing_node_id,incoming_node_id_1,incoming_node_id_2)=>({
    node_id,node_type,node_group_id:10,winning_node_id,losing_node_id,incoming_node_id_1,incoming_node_id_2,series_id:0});
  const nodes=[node(1,2,3,2,0,0),node(2,2,3,0,1,0),node(3,3,0,0,2,1)];
  const raw={node_groups:[{node_group_id:10,advancing_node_group_id:0,nodes,node_groups:[]}]};
  const result=upcomingBo5Node(raw);
  assert.equal(result.target.node_id,3);
  assert.deepEqual(result.route.feeders.map(([n,side])=>[n.node_id,side]),[[1,'upper'],[2,'lower']]);
  nodes.push(node(4,3,0,0,0,0));
  assert.equal(upcomingBo5Node(raw),null);
});
