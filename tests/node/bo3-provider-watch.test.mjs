import assert from 'node:assert/strict';
import test from 'node:test';
import {project,tieReceipt} from '../../tools/research/bo3-provider-watch-core.mjs';
import {summarize} from '../../tools/research/bo3-provider-watch-report.mjs';

const plan={fixture:'123',league:'200',series:'17',node:'3',teams:['401','405'],games:['21','22','23'],intervalSeconds:120};
const players=Array.from({length:10},(_,i)=>({account_id:100+i,hero_id:1+i,kills:0,deaths:0,assists:0,gold_per_min:210,gold_t:[0,1]}));
const frame={match_id:801,league_id:200,series_id:17,team_id_radiant:405,team_id_dire:401,players};
const odMap={match_id:801,leagueid:200,series_id:17,radiant_team_id:405,dire_team_id:401,radiant_win:false,duration:1700,players};
const stamp=s=>'2026-11-27T16:'+s+':00.000Z';
const receipt=(route,t,value)=>({route,at:stamp(t),sent:stamp(t),status:200,value});
const valve=matches=>project('valve',{info:{league_id:200},node_groups:[{nodes:[{node_id:3,series_id:17,
  team_id_1:401,team_id_2:405,matches}],node_groups:[]}]},plan);
const panda=(finished,end)=>project('panda',{id:123,number_of_games:3,status:'running',opponents:[{opponent:{id:5}},{opponent:{id:8}}],
  games:[{id:21,position:1,status:finished?'finished':'running',winner:{id:8},end_at:end}]},plan);

test('live draft and final statistics have distinct thresholds',()=>{
  const live=project('odLive',[frame,{...frame,series_id:16}],plan);
  assert.equal(live.maps.length,1);
  assert.equal(live.maps[0].detail,true);
  assert.equal(live.maps[0].winner,null);
  const detail=project('odDetail',odMap,plan,'801').maps[0];
  assert.equal(detail.winner,'401');
  assert.equal(detail.stats,true);
  assert.equal(detail.parsed,true);
  assert.equal(project('odDetail',{...odMap,players:[...players.slice(1),players[1]]},plan,'801').maps[0].detail,false);
  assert.equal(project('odDetail',{...odMap,duration:0},plan,'801').maps[0].stats,false);
  assert.throws(()=>project('odDetail',{...odMap,leagueid:900},plan,'801'));
  assert.equal(project('valveDetail',null,plan,'801').maps.length,0);
});
test('bracket gaps keep the original ordinal; ambiguous positions suppress cross-provider timings',()=>{
  const m={match_id:801,winning_team_id:405};
  const incomplete=valve([{match_id:0},m]);
  assert.equal(incomplete.maps[0].key,'2');
  assert.equal(valve([{...m,winning_team_id:800}]).maps[0].winner,null);
  const rows=[receipt('valve','21',incomplete),receipt('valve','24',valve([m]))];
  const result=summarize(rows,plan).maps[0];
  assert.equal(result.positionConflict,true);
  assert.equal(result.pandaEnd,null);
});
test('linked records distinguish discovery, assisted details and end time',()=>{
  const rows=[receipt('odLive','20',project('odLive',[frame],plan)),
    receipt('panda','20',panda(false,null)),receipt('odDetail','28',project('odDetail',odMap,plan,'801')),
    receipt('valve','29',valve([{match_id:801,winning_team_id:401}])),receipt('panda','30',panda(true,stamp('27')))];
  const result=summarize(rows.toReversed(),plan);
  assert.equal(result.maps[0].position,'1');
  assert.equal(result.maps[0].providers.od.nativeId.at,stamp('20'));
  assert.equal(result.maps[0].providers.od.winner.route,'odDetail');
  assert.equal(result.maps[0].providers.od.winnerAfterPandaEndSeconds,60);
  assert.equal(result.maps[0].providers.valve.winnerAfterFirstObservedSeconds,60);
  assert.equal(result.maps[0].providers.od.finalKdaAndGpm.at,stamp('28'));
  assert.equal(result.maps[0].providers.panda.nativeId,null);
  assert.equal(result.maps[0].providers.panda.winner.previousMissAt,stamp('20'));
  assert.equal(result.maps[0].providers.od.nativeId.previousMissAt,null);
  assert.equal(result.pandaGames[0].firstWinner,stamp('30'));
  assert.equal(result.calls.panda.maxDiscoveryGapSeconds,600);
  assert.equal(result.calls.odDetail.maxDiscoveryGapSeconds,null);
  assert.equal(summarize([...rows,receipt('panda','31',panda(true,stamp('26')))],plan).maps[0].pandaEnd,null);
});
test('STRATZ live discovery is only attributed after independent exact series membership',()=>{
  const found=project('stratzLive',{data:{live:{matches:[{matchId:801,leagueId:200,radiantTeamId:401,direTeamId:405}]}}},plan);
  const rows=[receipt('stratzLive','21',found)];
  assert.equal(summarize(rows,plan).maps.length,0);
  rows.push(receipt('valve','22',valve([{match_id:801}])));
  assert.equal(summarize(rows,plan).maps[0].providers.stratz.nativeId.at,stamp('21'));
  assert.throws(()=>project('stratz',{errors:[{}]},plan));
  assert.deepEqual(project('stratz',{data:{league:null}},plan),{maps:[],missingLeague:true});
});

test('overtime needs two distinct winners in the same latest pre-deadline fixture receipt',()=>{
  const item=(t,winners)=>receipt('panda',t,{maps:winners.map((winner,i)=>({key:String(i+1),winner}))});
  const tie=item('31',['5','8']), sweep=item('32',['5','5']);
  assert.equal(tieReceipt([tie],Date.parse(stamp('31'))),null);
  assert.equal(tieReceipt([sweep,tie],Date.parse(stamp('33'))),null);
  assert.equal(tieReceipt([sweep,tie],Date.parse(stamp('32'))),tie);
});
