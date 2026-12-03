import test from 'node:test';
import assert from 'node:assert/strict';
import {decodePublication, selectReserve} from '../../tools/research/dl30-pc2-lineups.mjs';
import {sha} from '../../tools/research/bo3-premier-details.mjs';
import {readScheduleInputs} from '../../tools/research/prepare-dl30-upcoming-bo3.mjs';

const publishedAt = '2026-12-03T11:00:00.000001Z';
const cutoff = '2026-12-03T11:00:00.000002Z';
const players = Array.from({length:5}, (_,i) => ({
  providerPlayerId:String(i+1), accountId:String(i+11), role:i+1
}));
const team = {providerTeamId:'7', bindingRevision:2, roleRevision:3, rosterSha256:'a'.repeat(64),
  boundAt:publishedAt, rolesConfirmedAt:publishedAt, players};
const local = players.map(p => ({...p, playerId:String(100+Number(p.role)), teamId:'20', conflict:false}));
const side = {providerTeamId:'7', bindingId:null, lineupReady:false, rosterAvailable:true, rosterObservationId:'4'};
function receipt(lineups) {
  const body = Buffer.from(JSON.stringify({format:'shared-confirmed-lineups-v1',origin:'pc2',lineups,unavailable:[]}));
  const index = Buffer.from(JSON.stringify({format:'shared-research-report-v1',name:'shared-confirmed-lineups-v1-pc2.json',
    reportFormat:'shared-confirmed-lineups-v1',sha256:sha(body)}));
  return {body,index,indexSha:sha(index),publishedAt};
}

test('registry receipt authenticates both digests and must predate the page',()=>{
  const row = receipt([team]);
  assert.equal(decodePublication(row,cutoff).publishedAt,publishedAt);
  assert.throws(()=>decodePublication({...row,body:Buffer.from('{}')},cutoff));
  assert.throws(()=>decodePublication({...row,indexSha:'0'.repeat(64)},cutoff));
  assert.throws(()=>decodePublication(row,publishedAt));
});

test('uses the PC2 five only for a missing PC1 binding and exact local identities',()=>{
  const snapshot = decodePublication(receipt([team]),cutoff);
  const found = selectReserve(side,snapshot,local);
  assert.equal(found.teamId,'20');
  assert.equal(found.selectedAt,publishedAt);
  assert.deepEqual(found.players.map(p=>p.playerId),local.map(p=>p.playerId));
  for (const bindingId of ['1','2']) assert.equal(selectReserve({...side,bindingId},snapshot,local),null);
  assert.equal(selectReserve(side,snapshot,local.slice(1)),null);
  assert.equal(selectReserve(side,snapshot,[...local,{...local[0],providerPlayerId:'6'}]),null);
  assert.equal(selectReserve(side,snapshot,[{...local[0],conflict:true},...local.slice(1)]),null);
  assert.equal(selectReserve(side,snapshot,[{...local[0],accountId:'888'},...local.slice(1)]),null);
  assert.equal(selectReserve(side,snapshot,[{...local[0],playerId:null},...local.slice(1)]),null);
});

test('ambiguous reports, duplicate accounts or late confirmations cannot supply a five',()=>{
  for (const lineups of [[team,team],[{...team,rolesConfirmedAt:cutoff}],[{...team,boundAt:null}],
    [{...team,players:[players[0],players[0],...players.slice(2)]}]]) {
    assert.equal(selectReserve(side,decodePublication(receipt(lineups),cutoff),local),null);
  }
});

test('paired page uses PC1 even after a newer publication, fetching the reserve only for gaps',async()=>{
  const teams = ['7','8'].map(providerTeamId=>({providerTeamId,name:null}));
  const snapshot_text = JSON.stringify({source:{provider:'pandascore',adapterVersion:'fixture',
    endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',fetchedAt:'2026-12-03T11:00:00.000Z',knownAt:null,
    payloadSha256:'0'.repeat(64),attempts:1,rateLimitRemaining:null},data:[{providerMatchId:'10',name:'test',
    status:'not_started',seriesBestOf:3,scheduledAt:'2026-12-04T11:00:00.000Z',opponents:teams,
    league:{providerLeagueId:'4125',name:'test'},tournament:{providerTournamentId:'22545',name:'group'},
    eventSeries:{providerEventSeriesId:'11243',name:'test'}}]});
  const page = {id:'1',cutoff,now:cutoff,snapshot_text,snapshot_sha256:sha(snapshot_text)};
  const ready = teams.map((t,i)=>({...side,...t,bindingId:String(i+1),lineupReady:true}));
  const bindings = ready.map((s,i)=>({...s,id:s.bindingId,teamId:String(20+i),usable:true,
    recordedAt:'2026-12-02T11:00:00Z',players:players.map((_,j)=>({accountId:String(40+i*5+j),
      playerId:String(70+i*5+j),identityStatus:'verified'}))}));
  async function replay(observed, read, roster=local) {
    const rows = [[page],[{opponents:observed}],bindings,roster];
    return readScheduleInputs({query:async()=>({rows:rows.shift()})},page.id,'10',read);
  }
  const publication = decodePublication(receipt([team]),cutoff);
  let calls = 0;
  const read = async at=>{calls++;assert.equal(at,cutoff);return publication;};
  const pc1 = await replay(ready,read);
  assert.equal(calls,0);
  assert.equal(pc1.sides[0].players[0].accountId,'40');
  const mixed = await replay([side,ready[1]],read);
  assert.equal(calls,1);
  assert.equal(mixed.sides[0].publicationSha256,publication.sha256);
  assert.equal(mixed.sides[1].bindingId,'2');
  const blocked = await replay([{...side,bindingId:'1'},ready[1]],read);
  assert.equal(blocked.reason,'LINEUP_UNCONFIRMED');
  assert.equal(calls,1);
  const unavailable = await replay([side,ready[1]],async()=>{throw Error('offline');});
  assert.equal(unavailable.reserveStatus,'registry_read_failed');
  assert.equal(unavailable.sides,undefined);
  const conflict = await replay([side,ready[1]],read,[{...local[0],conflict:true},...local.slice(1)]);
  assert.equal(conflict.reserveStatus,'pc1_account_conflict');
  const overlap = await replay([side,ready[1]],read,[{...local[0],playerId:bindings[1].players[1].playerId},...local.slice(1)]);
  assert.equal(overlap.reason,'LINEUP_IDENTITY_CONFLICT');
});
