import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcile} from '../../tools/research/bo3-six-source-audit.mjs';

function fixture() {
  const teams = ['11','22'], teamIds = [111,222], since = 1779000000;
  const maps = [600,700,800].map((duration,i) => ({
    target:'7', leagueid:'19696', series_id:i === 1 ? null : '7', match_id:String(i+1),
    start_time:since+i*1800, duration, radiant_win:i !== 1, radiant_team_id:'11', dire_team_id:'22', lobby_type:1,
  }));
  const matches = maps.map(m=>({id:m.match_id,winner:m.radiant_win?'11':'22',duration:m.duration}));
  const node = {bestOf:3,leagueId:'19696',providerSeriesId:'7',teams,reasons:[],matches,mapIds:['1','2','3'],score:[2,1]};
  const panda = {id:77,serieId:10590,numberOfGames:3,forfeit:false,status:'finished',
    opponents:[{id:222,name:'B'},{id:111,name:'A'}],results:[{team_id:111,score:2},{team_id:222,score:1}],
    games:maps.map((m,i)=>({id:i+10,position:i+1,matchId:77,length:m.duration,beginAt:new Date(m.start_time*1000).toISOString(),
      forfeit:false,status:'finished',winnerId:m.radiant_win?111:222}))};
  return {node,panda,teamIds,maps};
}
const check = ({node,panda,teamIds,maps}) => reconcile(node,panda,teamIds,maps);

test('binds an untagged map by numeric teams, winner, exact duration and time', () => {
  const f = fixture();
  const r = check(f);
  assert(r.sourceComplete);
  assert.deepEqual(r.countedMapIds,['1','2','3']);
  assert.deepEqual(r.teams,['A','B']);
  f.maps[1].series_id = '8';
  assert.throws(()=>check(f));
});

test('an extra Valve map requires unique scored games and overlapping playing time', () => {
  const f = fixture();
  const extra = {...f.maps[2],match_id:'4',duration:810};
  f.maps.push(extra);
  f.node.matches.push({id:'4',winner:'11',duration:810});
  f.node.mapIds.push('4');
  f.node.reasons.push('SOURCE_SCORE_MAP_COUNT_MISMATCH');
  assert.deepEqual(check(f).uncounted,[{mapId:'4',duration:810,overlapsCounted:['3']}]);
  assert(check(f).sourceComplete);
  extra.start_time += 9000;
  assert.equal(check(f).sourceComplete,false);
  extra.start_time = f.maps[2].start_time;
  extra.duration = f.node.matches[3].duration = 800;
  assert.throws(()=>check(f),/ambiguous/);
});

test('a confirmed series score cannot supply a missing game ID', () => {
  const f = fixture();
  f.maps.pop(); f.node.matches.pop(); f.node.mapIds.pop();
  const r = check(f);
  assert(!r.sourceComplete);
  assert.equal(r.missing[0].position,3);
  assert.deepEqual(r.countedMapIds,['1','2']);
});

test('conflicting score, map winner, reused position, forfeit and different opponents fail closed', () => {
  for (const change of [
    f => { f.node.score = [1,2]; }, f => { f.node.matches[1].winner = '11'; },
    f => { f.panda.games[1].position = 1; }, f => { f.panda.games[2].forfeit = true; },
    f => { f.maps[0].dire_team_id = '33'; },
  ]) {
    const f = fixture(); change(f); assert.throws(()=>check(f));
  }
});
