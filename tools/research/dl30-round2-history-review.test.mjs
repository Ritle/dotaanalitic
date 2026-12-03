import assert from 'node:assert/strict';
import test from 'node:test';
import {checkValveMembership,exclusion} from './dl30-round2-history-review.mjs';

const map = {matchId:'12',seriesKey:'opendota:7'};
const meta = {leagueId:'2',radiantProviderTeamId:'8',direProviderTeamId:'9'};
const record = {series_id:7,team_id_1:9,team_id_2:8,match_ids:['12','13']};
const grid = {info:{league_id:2},series_infos:[record]};

test('one protected sibling excludes the series even when the selected map is clear',()=>{
  const guard = {leagues:new Set(['4']),series:new Set(['opendota:5']),ids:new Set(['13'])};
  assert.equal(exclusion(map,'2',['12','13'],guard),'protected_series_member');
  assert.equal(exclusion(map,'4',['12'],guard),'protected_edition');
  assert.equal(exclusion({...map,seriesKey:'opendota:5'},'2',['12'],guard),'protected_series');
  assert.equal(exclusion(map,'2',['12'],guard),null);
});

test('Valve and the local snapshot must agree on league, unique series, teams and member IDs',()=>{
  assert.deepEqual(checkValveMembership(grid,map,meta,['13','12']),['12','13']);
  assert.throws(()=>checkValveMembership(grid,map,meta,['12']));
  assert.throws(()=>checkValveMembership({...grid,series_infos:[record,record]},map,meta,['12','13']));
  assert.throws(()=>checkValveMembership(grid,{...map,seriesKey:'opendota:8'},meta,['12','13']));
  assert.throws(()=>checkValveMembership(grid,map,{...meta,direProviderTeamId:'10'},['12','13']));
  assert.throws(()=>checkValveMembership(grid,map,{...meta,leagueId:'3'},['12','13']));
});
