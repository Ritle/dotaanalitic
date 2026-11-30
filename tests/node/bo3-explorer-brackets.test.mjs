import assert from 'node:assert/strict';
import {test} from 'node:test';
import {verifySeries} from '../../tools/research/bo3-explorer-brackets.mjs';
import {reviewBinding} from '../../tools/research/bo3-verify-rematch-queue.mjs';

function fixture(type=1) {
  const accounts=Array.from({length:10},(_,i)=>String(i+1));
  const target={id:'99',cutoff:'30000000',keys:[accounts.slice(0,5).sort().join('/'),accounts.slice(5).sort().join('/')]};
  const candidates=['11','12'].map((id,i)=>({id,series:'3',league:'4',start:10+5*i,end:14+5*i}));
  const mapById=new Map(candidates.map((m,i)=>[m.id,{id:m.id,series:m.series,league:m.league,start_time:m.start,
    duration:4,radiant_win:i===0,radiant:i?'202':'101',dire:i?'101':'202',lobby_type:1,tier:'professional',
    players:(i?[...accounts.slice(5),...accounts.slice(0,5)]:accounts).map((id,slot)=>[slot<5?slot:slot+123,id])}]));
  const info={series_id:3,series_type:type,team_id_1:101,team_id_2:202,start_time:10,match_ids:['11','12']};
  const node={node_id:7,series_id:3,node_type:type+1,team_id_1:202,team_id_2:101,team_1_wins:0,team_2_wins:2,
    has_started:true,is_completed:true,matches:candidates.map(m=>({match_id:m.id,winning_team_id:101,duration:4}))};
  const raw={info:{league_id:4,name:'synthetic'},series_infos:[info],node_groups:[{nodes:[node],node_groups:[]}]};
  const second=Object.fromEntries([...mapById.values()].map(m=>['m'+m.id,{id:Number(m.id),leagueId:4,
    startDateTime:m.start_time,endDateTime:m.start_time+m.duration,didRadiantWin:m.radiant_win,
    radiantTeamId:Number(m.radiant),direTeamId:Number(m.dire),
    players:m.players.map(([slot,id])=>({steamAccountId:Number(id),isRadiant:slot<128}))}]));
  return {target,candidates,raw,mapById,second,node,info};
}
const verify=({target,candidates,raw,mapById,second})=>verifySeries(target,candidates,raw,mapById,second);

test('confirms a terminal BO3 after sides switch and records BO2 outside the existing history cohort',()=>{
  assert.deepEqual(verify(fixture()).wins,[2,0]);
  const bo2=verify(fixture(3));
  assert.equal(bo2.bestOf,2);
  assert.equal(bo2.countsInHistory,false);
  assert.equal(bo2.winnerTargetSide,'A');
});

test('requires the whole map list, stable fives, and strict completion before target',()=>{
  const m=fixture();
  m.info.match_ids.push('13');
  assert.throws(()=>verify(m),/full series/);
  m.info.match_ids.pop();
  m.target.cutoff='19000000';
  assert.throws(()=>verify(m),/at or after/);
  m.target.cutoff='30000000';
  m.mapById.get('12').players[0][1]='11';
  assert.throws(()=>verify(m),/lineup differs/);
});

test('requires matching second-source evidence where Valve has only a series list',()=>{
  const m=fixture();
  m.raw.node_groups=[];
  assert.equal(verify(m).evidence,'valve_catalogue_opendota_stratz');
  m.second.m12.didRadiantWin=true;
  assert.throws(()=>verify(m));
});

test('retains a one-map BO2 as a disputed listing while admitting a bracket BO1',()=>{
  const m=fixture(3);
  m.info.match_ids.pop();
  m.candidates.pop();
  m.raw.node_groups=[];
  const held=reviewBinding(m.target,m.candidates,m.raw,m.mapById,m.second);
  assert.deepEqual([held.status,held.actual,held.expected],['held',1,2]);
  m.info.series_type=0;
  m.node.node_type=1;
  m.node.matches.pop();
  m.node.team_2_wins=1;
  m.raw.node_groups=[{nodes:[m.node],node_groups:[]}];
  const confirmed=reviewBinding(m.target,m.candidates,m.raw,m.mapById,m.second);
  assert.deepEqual([confirmed.status,confirmed.bestOf,confirmed.winnerTargetSide],['confirmed',1,'A']);
});
