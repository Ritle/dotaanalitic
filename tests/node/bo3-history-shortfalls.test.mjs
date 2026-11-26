import assert from 'node:assert/strict';
import test from 'node:test';
import {missingPlayers,validWitness} from '../../tools/research/bo3-history-shortfalls.mjs';

const players=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>({slot,account:String(i+10)}));
const match={match_id:'125',series_id:'50',leagueid:'9',tier:'professional',lobby_type:1,result_present:true,
  start_time:1704067200,duration:2500,radiant_team_id:'7',dire_team_id:'8',players};
const end=match.start_time+match.duration;
test('counts a completed tournament map for the exact numeric account before the strict cutoff',()=>{
  assert(validWitness(match,'15',end+1));
  assert(!validWitness(match,'15',end));
  assert(!validWitness(match,'1',end+1));
  assert(validWitness({...match,players:players.toReversed()},'15',end+1));
  for(const patch of [{lobby_type:7},{tier:'amateur'},{leagueid:'19696'},{result_present:false},
    {players:players.slice(1)},{players:[...players.slice(1),players[1]]},
    {players:[...players.slice(1),{slot:0,account:'4294967295'}]},{dire_team_id:'7'}]){
    assert(!validWitness({...match,...patch},'15',end+1));
  }
});
test('keeps exactly the short players, distinguishes unbound accounts and forbids double counting',()=>{
  const lineup=players.map(p=>({playerId:p.account,accountId:p.account}));
  const target={seriesKey:'target',mapIds:['1'],cutoffAtUs:'9',teamA:lineup.slice(0,5),teamB:lineup.slice(5)};
  const maps=Array.from({length:5},(_,i)=>({...target,matchId:String(20+i),seriesKey:'earlier',
    startedAtUs:'4',completedAtUs:'8',isPro:true}));
  assert.deepEqual(missingPlayers(target,maps),[]);
  maps[0]={...maps[0],teamA:[{...lineup[0],accountId:'99'},...lineup.slice(1,5)]};
  assert.deepEqual(missingPlayers(target,maps),[{...lineup[0],maps:4}]);
  for(const patch of [{matchId:'20'},{matchId:'1'},{seriesKey:'target'},{isPro:null},{completedAtUs:'9'}]){
    assert.throws(()=>missingPlayers(target,[...maps,{...maps[0],matchId:'111',...patch}]));
  }
});
