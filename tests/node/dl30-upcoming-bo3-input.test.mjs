import test from 'node:test';
import assert from 'node:assert/strict';
import {readScheduleInputs,selectMeeting,selectedSides} from '../../tools/research/prepare-dl30-upcoming-bo3.mjs';
import {createHash} from 'node:crypto';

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

test('only a fresh Swiss placeholder waits for pairing and skips lineup queries',async()=>{
  const fetchedAt = '2026-12-03T11:00:00.000Z';
  for (const teams of [[],['7'],['7','7']]) {
    const meeting = match('10',teams);
    meeting.name = 'Round 3';
    meeting.league = {providerLeagueId:'4125',name:'DreamLeague'};
    meeting.tournament.name = 'Group Stage';
    meeting.eventSeries.name = 'Season 30';
    meeting.opponents.forEach(team=>{team.name=null;});
    const snapshot_text = JSON.stringify({source:{provider:'pandascore',adapterVersion:'fixture',
      endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',fetchedAt,knownAt:null,
      payloadSha256:'0'.repeat(64),attempts:1,rateLimitRemaining:null},data:[meeting]});
    const snapshot_sha256 = createHash('sha256').update(snapshot_text).digest('hex');
    let queries = 0;
    const db = {query:async()=>{assert.equal(++queries,1);return {rows:[{id:'1',snapshot_text,snapshot_sha256,cutoff,now:cutoff}]};}};
    const report = await readScheduleInputs(db,null);
    assert.equal(report.status,teams.length<2?'awaiting_pairing':'unavailable');
    assert.equal(report.reason,teams.length<2?'SWISS_PAIRING_PENDING':'SCHEDULE_OPPONENTS_INCOMPLETE');
    assert.equal(report.forecastIssued,false);
    assert.equal(report.feature,undefined);
    const stale = await readScheduleInputs({query:async()=>({rows:[{id:'1',snapshot_text,snapshot_sha256,cutoff,
      now:'2026-12-03T11:10:00.000000Z'}]})},null);
    assert.equal(stale.status,'unavailable');
    assert.equal(stale.reason,'SCHEDULE_SOURCE_STALE');
  }
});
