import assert from 'node:assert/strict';
import {test} from 'node:test';
import {example} from '../../tests/fixtures/dl30-playoff-series.mjs';
import {reconcilePlayoffSlot} from './reconcile-dl30-playoff-bo3.mjs';


test('registry time before observation excludes just that slot and still verifies the snapshot',()=>{
  const input=example();
  input.receipt.storedAt='2026-12-09T08:59:59.999999Z';
  for(const match of [null,input.match]){
    const row=reconcilePlayoffSlot({...input,match});
    assert.equal(row.status,'clock_conflict');
    assert.equal(row.reason,'WITNESS_BEFORE_INPUT');
    assert.equal(row.hasForecast,true);
    assert.equal(row.teamAWon,undefined);
  }
  assert.throws(()=>reconcilePlayoffSlot({...input,snapshot:Buffer.from('{}')}),/digest mismatch/);
  input.receipt.storedAt='2026-12-09T09:00:00.000000Z';
  assert.equal(reconcilePlayoffSlot(input).status,'eligible');
});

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
