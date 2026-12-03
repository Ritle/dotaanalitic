import test from 'node:test';
import assert from 'node:assert/strict';
import {selectMeeting,selectedSides} from '../../tools/research/prepare-dl30-upcoming-bo3.mjs';

const cutoff = '2026-12-03T11:00:00.000001Z';
const match = (id,teams) => ({providerMatchId:id,status:'not_started',seriesBestOf:3,
  scheduledAt:'2026-12-04T11:00:00.000Z',eventSeries:{providerEventSeriesId:'11243'},
  tournament:{providerTournamentId:'22545'},opponents:teams.map(providerTeamId=>({providerTeamId}))});
const pair = match('10',['7','8']);
const sides = pair.opponents.map((team,i)=>({...team,rosterAvailable:true,lineupReady:true,bindingId:String(i+1),rosterObservationId:'111'}));
const bindings = sides.map((s,i)=>({...s,id:s.bindingId,teamId:i?'2':'10',usable:true,recordedAt:'2026-12-03T11:00:00.000000Z',
  players:Array.from({length:5},(_,p)=>({identityStatus:'verified',accountId:String(10+5*i+p),playerId:String(20+5*i+p)}))}));

test('selects earliest paired BO3 without conditioning on available history',()=>{
  const rows = [match('2',[]),pair,match('11',['9','12']),{...pair,providerMatchId:'3',scheduledAt:'2026-12-03T11:00:00.000Z'},
    {...pair,seriesBestOf:1},{...pair,status:'running'},{...pair,tournament:{providerTournamentId:'other'}}];
  assert.deepEqual(selectMeeting(rows,cutoff),{futureCount:3,pairedCount:2,meeting:pair});
  assert.equal(selectMeeting(rows,cutoff,'2').meeting.providerMatchId,'2');
  assert.equal(selectMeeting(rows,cutoff,'999').meeting,null);
  assert.equal(selectMeeting([rows[0]],cutoff).pairedCount,0);
});

test('retains the saved binding on each side and requires it strictly before the page',()=>{
  const {sides:found} = selectedSides(pair,sides,bindings,cutoff);
  assert.deepEqual(found.map(s=>[s.providerTeamId,s.bindingId,s.players[0].accountId]),[['8','2','15'],['7','1','10']]);
  assert.throws(()=>selectedSides(pair,sides,[{...bindings[0],recordedAt:cutoff},bindings[1]],cutoff),/invalid binding/);
  assert.throws(()=>selectedSides(pair,[sides[0],sides[0]],bindings,cutoff),/pair mismatch/);
});

test('reports incomplete opponents, missing evidence, pending lineup and overlapping accounts',()=>{
  assert.equal(selectedSides(match('1',['7']),[],[],cutoff).reason,'SCHEDULE_OPPONENTS_INCOMPLETE');
  assert.equal(selectedSides(pair,undefined,[],cutoff).reason,'READINESS_OBSERVATION_MISSING');
  assert.equal(selectedSides(pair,[{...sides[0],rosterAvailable:false},sides[1]],[],cutoff).reason,'TOURNAMENT_ROSTER_MISSING');
  assert.equal(selectedSides(pair,[{...sides[0],lineupReady:false},sides[1]],[],cutoff).reason,'LINEUP_UNCONFIRMED');
  const conflict = structuredClone(bindings);
  conflict[0].players[1].accountId = conflict[1].players[2].accountId;
  assert.equal(selectedSides(pair,sides,conflict,cutoff).reason,'LINEUP_IDENTITY_CONFLICT');
});
