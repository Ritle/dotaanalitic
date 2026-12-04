import assert from 'node:assert/strict';
import test from 'node:test';
import {compareFirstClock,compareRoundOneMeeting} from '../../tools/research/compare-dl30-round1-results.mjs';

const start='2026-12-02T10:00:00Z',end='2026-12-02T10:40:00Z';
test('requires a corroborated game clock and retains the earlier of the two sources',()=>{
  assert.equal(compareFirstClock('2026-12-02T10:01:00Z',start,2400,[end,end]).deltaSeconds,60);
  assert.equal(compareFirstClock('2026-12-02T09:59:30Z',start,2400,[end]).cutoff,'2026-12-02T09:59:30.000Z');
  assert.equal(compareFirstClock(start,start,2400,[]).cutoff,null);
  assert.equal(compareFirstClock(start,start,2400,[end,'2026-12-02T10:40:01Z']).clockStatus,'native_clock_conflict');
});

test('uses numeric bindings when the native team order is reversed and exposes a contradictory winner',()=>{
  const teams=[{panda:'10',native:'101'},{panda:'20',native:'202'}];
  const played=(id,position,begin_at,end_at)=>({id,match_id:1,position,status:'finished',finished:true,forfeit:false,
    begin_at,end_at,winner:{id:10,type:'Team'}});
  const match={id:1,tournament_id:22545,serie_id:11243,name:'Synthetic',videogame:{slug:'dota-2'},
    status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,
    begin_at:start,end_at:'2026-12-02T12:00:00Z',winner_id:10,winner_type:'Team',
    opponents:teams.map(t=>({type:'Team',opponent:{id:t.panda,name:'Synthetic '+t.panda}})),
    results:[{team_id:10,score:2},{team_id:20,score:0}],
    games:[played(12,2,'2026-12-02T11:00:00Z','2026-12-02T12:00:00Z'),played(11,1,start,end)]};
  const node={leagueId:'20635',providerSeriesId:'7',nodeId:'8',bestOf:3,reasons:[],teams:['202','101'],
    score:[0,2],mapIds:['21','22'],matches:['21','22'].map(id=>({id,winner:'101',duration:2400})),reportedSeriesStartAt:start};
  const series={series_id:'7',match_ids:['21','22']};
  const checkpoint={meetingId:'1',nodeId:'8',maps:[{mapId:'21',pandaGameId:'11',endedAt:end,detailsObservedAt:end},
    {mapId:'22',pandaGameId:'12'}]};
  const check=(n,s=series)=>compareRoundOneMeeting(match,match.end_at,{meeting:'1',teams,series:'7'},n,s,checkpoint);
  assert.equal(check(node).sameWinner,true);
  const disputed=check({...node,score:[2,0],matches:node.matches.map(m=>({...m,winner:'202'}))});
  assert.equal(disputed.sameWinner,false);
  assert.equal(disputed.sameScore,false);
  assert.equal(disputed.sameMaps,false);
  assert.equal(disputed.clockStatus,'corroborated');
  assert.throws(()=>check(node,{...series,match_ids:['22','21']}),/map membership or order conflict/);
});
