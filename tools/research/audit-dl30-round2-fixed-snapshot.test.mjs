import assert from 'node:assert/strict';
import test from 'node:test';
import {selectSnapshotLineups} from './audit-dl30-round2-fixed-snapshot.mjs';

const cutoff='2026-12-02T23:50:02.509Z';
function fixture(){
  const teams=[{id:'100',bindingId:'1'},{id:'200',bindingId:'2'}];
  const bindings=teams.map((team,side)=>({id:team.bindingId,providerTeamId:team.id,teamId:String(20-side),
    recordedAt:'2026-12-02T22:00:00.000001Z',usable:true,players:Array.from({length:5},(_,i)=>({
      id:String(side*5+i+1),playerId:String(side*5+i+1),accountId:String(side*5+i+101),identityStatus:'verified'}))}));
  teams.forEach((team,i)=>team.players=bindings[i].players.map(p=>({id:p.id,accountId:p.accountId})));
  const meeting={teams};
  const observation={observedAt:cutoff,opponents:teams.map(team=>({providerTeamId:team.id,bindingId:team.bindingId,lineupReady:true,rosterAvailable:true}))};
  return {meeting,bindings,observation};
}
test('a later owner revision never replaces the five on the original page',()=>{
  const f=fixture();
  f.bindings.push({...structuredClone(f.bindings[0]),id:'3',recordedAt:'2026-12-03T11:29:21.109981Z'});
  assert.deepEqual(selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff).map(b=>b.id),['2','1']);
});
test('selection exactly at the cutoff is not known strictly before it',()=>{
  const f=fixture();f.bindings[0].recordedAt=cutoff;
  assert.throws(()=>selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff),/BINDING_NOT_BEFORE_SNAPSHOT/);
});
test('a later binding explicitly substituted into the page is rejected',()=>{
  const f=fixture();f.bindings[0].recordedAt='2026-12-03T11:29:21.109981Z';
  assert.throws(()=>selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff),/BINDING_NOT_BEFORE_SNAPSHOT/);
});
test('a different binding on the saved observation cannot be silently reconciled',()=>{
  const f=fixture();f.observation.opponents[0].bindingId='999';
  assert.throws(()=>selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff),/PAGE_BINDING_MISMATCH/);
});
test('the ten stable accounts must be distinct across both sides',()=>{
  const f=fixture();f.bindings[1].players[0].accountId=f.bindings[0].players[0].accountId;
  f.meeting.teams[1].players[0].accountId=f.bindings[0].players[0].accountId;
  assert.throws(()=>selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff),/LINEUP_IDENTITY_CONFLICT/);
});
test('a row from a later page is not evidence for the original snapshot',()=>{
  const f=fixture();f.observation.observedAt='2026-12-02T23:58:41.384Z';
  assert.throws(()=>selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff),/OBSERVATION_CUTOFF_MISMATCH/);
});
test('swapping provider sides preserves canonical ordering without guessing Radiant',()=>{
  const f=fixture(),expected=selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff);
  f.meeting.teams.reverse();f.observation.opponents.reverse();
  assert.deepEqual(selectSnapshotLineups(f.meeting,f.bindings,f.observation,cutoff),expected);
});
