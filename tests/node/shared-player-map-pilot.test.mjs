import assert from 'node:assert/strict';
import test from 'node:test';
import {compareHistory} from '../../tools/research/prepare-shared-player-map-pilot.mjs';
import {restorePlayerMaps} from '../../tools/research/restore-shared-player-maps.mjs';

test('map agreement includes the accounts on each side and the actual outcome', () => {
  const players = [0,1,2,3,4,128,129,130,131,132].map((slot,i) =>
    ({player_slot:slot,account_id:String(i+1),hero_id:i+1}));
  const match = {match_id:'1',start_time:100,duration:20,radiant_win:false,leagueid:'6',
    radiant_team_id:'7',dire_team_id:'8',players:[...players].reverse()};
  const prior = {isPro:true,ingestState:'accepted',outcome:{status:'verified'},matchId:'1',
    startedAtUs:'100000000',endedAtUs:'120000000',radiantWin:false,
    players:players.map(p => ({playerSlot:p.player_slot,sourceAccountId:p.account_id}))};
  const meta = {leagueId:'6',radiantProviderTeamId:'7',direProviderTeamId:'8'};
  compareHistory(match,prior,meta);
  assert.throws(() => compareHistory({...match,radiant_win:true},prior,meta));
  const swap = players.map(p => ({...p}));
  [swap[0].account_id,swap[5].account_id] = [swap[5].account_id,swap[0].account_id];
  assert.throws(() => compareHistory({...match,players:swap},prior,meta));
  swap[0] = {...players[0],hero_id:players[1].hero_id};
  swap[5] = players[5];
  assert.throws(() => compareHistory({...match,players:swap},prior,meta));
});

test('an unregistered package cannot open a transaction', async () => {
  const db = {transaction() { throw Error('unexpected_db_access'); }};
  await assert.rejects(restorePlayerMaps(db,Buffer.from('{"maps":[]}'),'apply'), /unregistered_map_package/);
});
