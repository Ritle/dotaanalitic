import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {reconcilePlayoffSlot} from './reconcile-dl30-playoff-bo3.mjs';

const study='11f9c1efd6ce0b633d32fae1d855ef2a71b039c6a46ec7a1ae1da82a43e9097c';
function example() {
  // Synthetic times, maps and identities. Only the scope and team namespace match the protocol.
  const slot='1847936',teamIds=['134536','128329'];
  const players=Array.from({length:11},(_,i)=>({playerId:String(201+i),accountId:String(301+i)}));
  const owners=new Map(players.map(p=>[p.accountId,p.playerId]));
  owners.set('901',players[0].playerId);
  const five=[players.slice(0,5),players.slice(5,10)];
  const scheduledAt='2026-12-09T11:00:00Z',observedAt='2026-12-09T09:00:00Z', source='a'.repeat(64);
  const snapshot=Buffer.from(JSON.stringify({format:'private-dl30-playoff-bo3-v1',study,slot,
    current:{id:slot,format:3,teams:teamIds.map(id=>({id:Number(id)})),scheduledAt},features:five,source,
    cutoffAtUs:String(Date.parse(observedAt)*1000)}));
  const receipt={storedAt:'2026-12-09T09:00:01.000000Z',data:{format:'dl30-playoff-bo3-commitment-v1',study,
    slot,teamIds,scheduledAt,observedAt,providerSha256:source,privateSha256:createHash('sha256').update(snapshot).digest('hex')}};
  const games=[1,2,3].map((position,i)=>({id:41+i,position,match_id:Number(slot),status:'finished',finished:true,forfeit:false,
    winner:{id:Number(teamIds[i===0?1:0]),type:'Team'},begin_at:'2026-12-09T'+(10+i)+':00:00Z',end_at:'2026-12-09T'+(10+i)+':40:00Z'}));
  const match={id:Number(slot),league_id:4125,tournament_id:22557,serie_id:11243,videogame:{slug:'dota-2'},
    name:'Synthetic playoff',status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,
    begin_at:games[0].begin_at,end_at:games[2].end_at,winner_id:Number(teamIds[0]),winner_type:'Team',
    opponents:teamIds.toReversed().map(id=>({type:'Team',opponent:{id:Number(id),name:'synthetic'}})),
    results:[{team_id:Number(teamIds[0]),score:2},{team_id:Number(teamIds[1]),score:1}],games:games.toReversed()};
  const maps=games.map((g,i)=>({id:String(51+i),position:g.position,number_verified:true,first_id:'51',
    receipt_id:String(61+i),winner_a:i!==0,isPro:true,began:g.begin_at,ended:g.end_at,
    radiantTeamId:i%2?'8261500':'10182357',direTeamId:i%2?'10182357':'8261500',
    lineup:(i%2?five.toReversed():five).flatMap((side,s)=>side.map((p,j)=>[s*128+j,p.accountId])).reverse()}));
  return {slot,receipt,snapshot,owners,match,fetchedAt:'2026-12-09T13:00:00Z',
    canonical:{meetingId:slot,seriesId:'71',teamIds,maps}};
}

test('complete 2:1, reversed teams and slots, earlier-than-scheduled start',()=>{
  const input=example();const r=reconcilePlayoffSlot(input);
  assert.equal(r.status,'eligible');assert.equal(r.opening,'matched');assert.equal(r.laterLineup,'unchanged');
  assert.equal(r.verifiedMaps,3);assert.equal(r.teamAWon,true);
  assert.equal(r.firstMapAt,'2026-12-09T10:00:00Z');
});

test('the earlier first-map clock takes precedence; equality and a one-microsecond delay are too late',()=>{
  const input=example();
  input.canonical.maps[0].began='2026-12-09T09:59:58.000010Z';
  for(const [suffix,expected] of [['000009','eligible'],['000010','late'],['000011','late']]){
    input.receipt.storedAt='2026-12-09T09:59:58.'+suffix+'Z';assert.equal(reconcilePlayoffSlot(input).status,expected);
  }
  input.canonical.maps[0].began='2026-12-09T10:01:00Z';
  input.receipt.storedAt='2026-12-09T10:00:00.000000Z';
  assert.equal(reconcilePlayoffSlot(input).status,'late');
});

test('a verified alternate account matches; an unknown account stays unresolved; a distinct player is a replacement',()=>{
  const input=example(), row=input.canonical.maps[0].lineup.find(([slot])=>slot===0);
  row[1]='901';assert.equal(reconcilePlayoffSlot(input).opening,'matched');
  row[1]='999';assert.equal(reconcilePlayoffSlot(input).status,'lineup_unverified');
  row[1]='311';assert.equal(reconcilePlayoffSlot(input).status,'opening_mismatch');
});
test('a later substitute is retained as a stratum on the original forecast',()=>{
  const input=example();input.canonical.maps[1].lineup.find(([s])=>s===128)[1]='311';
  assert.deepEqual([reconcilePlayoffSlot(input).status,reconcilePlayoffSlot(input).laterLineup],['eligible','changed']);
  input.canonical.maps[1].lineup=null;
  assert.equal(reconcilePlayoffSlot(input).laterLineup,'unknown');
});
test('technical map, technical meeting, advantage, changed format and unfinished series remain in coverage',()=>{
  for(const [patch,expected] of [[{forfeit:true},'technical'],[{game_advantage:1},'technical'],[{number_of_games:5},'format_changed'],[{status:'running'},'pending']]){
    const input=example();Object.assign(input.match,patch);assert.equal(reconcilePlayoffSlot(input).status,expected);
  }
  const input=example();input.match.games[0].forfeit=true;assert.equal(reconcilePlayoffSlot(input).status,'technical');
});
test('missing receipts, missing maps, misbound series, non-pro maps and conflicting labels cannot score',()=>{
  const input=example();
  assert.equal(reconcilePlayoffSlot({...input,receipt:null,snapshot:null}).status,'no_forecast');
  assert.equal(reconcilePlayoffSlot({...input,match:null}).status,'pending');
  assert.equal(reconcilePlayoffSlot({...input,canonical:{...input.canonical,meetingId:'100'}}).status,'canonical_unverified');
  input.canonical.maps[1].isPro=false;assert.equal(reconcilePlayoffSlot(input).status,'canonical_unverified');
  input.canonical.maps[1].isPro=true;input.canonical.maps[2].winner_a=false;
  assert.equal(reconcilePlayoffSlot(input).status,'canonical_unverified');
  input.canonical.maps.pop();assert.equal(reconcilePlayoffSlot(input).status,'canonical_unverified');
});
test('corrupt private snapshot and unexpected scope fail closed',()=>{
  const input=example();assert.throws(()=>reconcilePlayoffSlot({...input,snapshot:Buffer.from('{}')}));
  assert.throws(()=>reconcilePlayoffSlot({...input,slot:'1847966'}));
  input.match.tournament_id=22545;assert.equal(reconcilePlayoffSlot(input).status,'fixture_changed');
});

test('2:0 closes on the second verified map, with a cancelled third game left unplayed',()=>{
  const input=example();
  const [third,,first]=input.match.games;
  first.winner.id=input.match.winner_id;
  Object.assign(third,{status:'canceled',finished:false,winner:null,begin_at:null,end_at:null});
  input.match.results[1].score=0;
  input.canonical.maps[0].winner_a=true;input.canonical.maps.pop();
  assert.equal(reconcilePlayoffSlot(input).verifiedMaps,2);
  input.match.status='canceled';assert.equal(reconcilePlayoffSlot(input).status,'cancelled');
});

test('lossy timestamps, duplicate players and a changed opponent prevent eligibility',()=>{
  const input=example(), fullTime=input.receipt.storedAt;
  input.receipt.storedAt=new Date(fullTime).toISOString();
  assert.throws(()=>reconcilePlayoffSlot(input),/six digits/);
  input.receipt.storedAt=fullTime;
  const rows=input.canonical.maps[0].lineup;
  rows[0][1]=rows[1][1];
  assert.equal(reconcilePlayoffSlot(input).status,'lineup_unverified');
  input.match.opponents[0].opponent.id=1888;
  assert.equal(reconcilePlayoffSlot(input).status,'provider_unverified');
});
