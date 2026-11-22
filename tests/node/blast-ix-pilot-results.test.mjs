import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {nativeMembership,providerState,reviewedTeamIds} from '../../tools/research/blast-ix-pilot-results.mjs';

const {sources}=JSON.parse(await readFile('docs/evidence/s3-09-blast-ix-native-map-sources.json'));
const meeting=sources.panda.rows.find(m=>m.id==='1816457');
const teams=await reviewedTeamIds();
const rows=sources.od.rows.filter(r=>r.series_id==='1170610');
const target={matchId:meeting.id,stageId:meeting.stage,teams:meeting.teams};
const header={id:meeting.id,league_id:'5319',serie_id:'11187',tournament_id:meeting.stage,number_of_games:3,
  videogame:{slug:'dota-2'},opponents:meeting.teams.map(t=>({type:'Team',opponent:t})),status:'running'};
test('in-progress matches remain pending even with partial scores',()=>{
  assert.deepEqual(providerState({...header,results:[{score:1}]},target,sources.panda.fetchedAt),{status:'running'});
  assert.throws(()=>providerState({...header,id:'1816459'},target,sources.panda.fetchedAt));
  assert.throws(()=>providerState({...header,tournament_id:'1'},target,sources.panda.fetchedAt));
});
test('reconcile archived maps using numeric teams even when local names differ',()=>{
  const sample=rows.toReversed().map(r=>({...r,radiant:'old name',dire:'old name'}));
  const result=nativeMembership(meeting,sample,teams);
  assert.deepEqual(result.membership.maps.map(r=>r.nativeMapId),['9098185996','9098298585']);
  assert.deepEqual(result.nativeRows.map(r=>r.radiant),rows.map(r=>r.radiant));
});
test('missing membership, extra siblings, wrong teams, clock or conflicting winner require more evidence',()=>{
  for(const input of [rows.slice(1),[...rows,rows[0]],...[
    {series_id:null},{series_id:'4'},{dire_team_id:'7'},{start_time:rows[0].start_time+1000},
    {duration:rows[0].duration+1},{radiant_win:!rows[0].radiant_win}
  ].map(change=>[{...rows[0],...change},rows[1]])])assert.throws(()=>nativeMembership(meeting,input,teams));
});
