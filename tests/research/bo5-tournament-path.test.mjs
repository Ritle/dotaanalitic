import assert from 'node:assert/strict';
import test from 'node:test';
import {classify, project} from '../../tools/research/bo5-tournament-path.mjs';

const info = {series_id:70, start_time:200, team_id_1:32, team_id_2:41, match_ids:['99','100']};
const node = {series_id:70, has_started:true, is_completed:true, team_id_1:41, team_id_2:32,
  matches:[{match_id:'100'},{match_id:'99'}]};
const league = (series, nodes) => ({info:{league_id:8}, series_infos:series,
  node_groups:[{nodes:[], node_groups:[{nodes,node_groups:[]}]}]});

test('source retains series without a bracket and verifies played nested nodes in either team order', () => {
  assert.equal(project(league([info], []), '8')[0].bracket, false);
  assert.equal(project(league([info], [node]), '8')[0].bracket, true);
  for (const bad of [{...node, matches:[{match_id:'99'}]}, {...node, team_id_2:45}, {...node, series_id:80}]) {
    assert.throws(() => project(league([info], [bad]), '8'));
  }
  assert.throws(() => project(league([info,{...info,series_id:80}], []), '8'));
});

test('records actual use, reserved targets, missing inventory and unresolved completion independently', () => {
  const map = {matchId:'10', startedAtUs:'50', endedAtUs:'99'};
  const used = new Set(['10']), none = new Set(), eligible = {reasons:[]};
  const assess = (m, usedIds = none, excluded = none, result = eligible) => classify(m, 100n, usedIds, excluded, result);
  assert.equal(assess(map, used).status, 'used');
  assert.equal(assess(null).status, 'absent');
  assert.deepEqual(assess(map, none, used).reasons, ['RESERVED_BO5_MAP']);
  assert.deepEqual(assess(map, none, none, {reasons:['IDENTITY_CONFLICT']}).reasons, ['IDENTITY_CONFLICT']);
  for (const endedAtUs of [null,'100','101']) {
    assert.deepEqual(assess({...map, endedAtUs}).reasons, ['COMPLETION_BEFORE_CUTOFF_UNVERIFIED']);
    assert.throws(() => assess({...map, endedAtUs}, used));
  }
  assert.throws(() => assess(map));
  assert.throws(() => assess(map, used, used));
});
