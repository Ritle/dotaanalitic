import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha,pinned} from './research-inputs.mjs';
import {verifyMap,verifyPacket,exactScope} from './descriptive-r4-protocols.mjs';

// Synthetic map, independent of the private receipts.
const ref={id:'9001',league:'2',series:'5',series_type:1,start_time:1767225600,radiant:'11',dire:'12'};
const catalogue={leagues:[{id:'2'}],heroIds:Array.from({length:10},(_,i)=>i+1)};
const now='2026-01-03T00:00:00.000Z';
function fixture(){
  return {format:'shared-player-map-v1',matchId:'9001',fetchedAt:'2026-01-02T00:00:00.000Z',
    originalSha256:'a'.repeat(64),projection:{match_id:'9001',leagueid:'2',series_id:'5',series_type:1,
      start_time:ref.start_time,duration:60,radiant_win:true,lobby_type:1,radiant_team_id:'11',dire_team_id:'12',
      players:catalogue.heroIds.map((hero_id,i)=>({player_slot:i<5?i:128+i-5,account_id:String(1001+i),hero_id}))}};
}
const verify=(record,reference=ref,links=['1001'])=>verifyMap(Buffer.from(JSON.stringify(record)),reference,links,catalogue,now);

test('valid private projection yields only identifiers, timestamp, hash and link count',()=>{
  const record=fixture();
  assert.deepEqual(verify(record),{id:'9001',league:'2',series:'5',fetchedAt:record.fetchedAt,
    artifact:sha(JSON.stringify(record)),accountLinks:1});
});
test('rejects a wrong side, start, series, format, league or selected account',()=>{
  for(const change of [{radiant:'12',dire:'11'},{start_time:1},{series:'9'},{series_type:2},{league:'3'}])
    assert.throws(()=>verify(fixture(),{...ref,...change}),/membership_changed/);
  for(const links of [[],['1001','1001'],['999']])
    assert.throws(()=>verify(fixture(),ref,links),/account_link_mismatch/);
});
test('rejects extra fields, duplicate accounts, incomplete slots and future observations',()=>{
  for(const mutate of [r=>r.projection.chat=[],r=>r.projection.players[1].account_id='1001',
      r=>r.projection.players.pop(),r=>r.fetchedAt='2026-01-04T00:00:00.000Z']){
    const r=fixture();mutate(r);assert.throws(()=>verify(r));
  }
});
test('rejects any extra, missing or substituted protocol',()=>{
  exactScope(['1','2'],['2.json','1.json']);
  for(const files of [['1.json'],['1.json','1.json'],['1.json','2.json','3.json']])
    assert.throws(()=>exactScope(['1','2'],files),/packet_scope_changed/);
});
test('public receipt covers exactly the registered IDs and 14 series, without profiles or outcomes',async()=>{
  const r=JSON.parse(await readFile('docs/evidence/descriptive-r4-protocols-20261224.json'));
  const reg=await pinned('docs/evidence/descriptive-r4-exclusion-registration-20261224.json',r.registrationSha256);
  const {inventory}=await pinned('docs/evidence/descriptive-r4-exclusion-snapshot-20261224.json',reg.snapshotSha256);
  assert.equal(r.snapshotSha256,reg.snapshotSha256);
  assert.deepEqual(r.maps.map(m=>m.id),inventory.mapIds);
  assert.deepEqual([...new Set(r.maps.map(m=>m.series))].sort(),inventory.openDotaSeriesIds);
  for(const m of r.maps)assert.deepEqual(Object.keys(m).sort(),['accountLinks','artifact','fetchedAt','id','league','series']);
  assert.equal(r.maps.reduce((n,m)=>n+m.accountLinks,0),154);
  assert.equal(sha(r.maps.map(m=>m.id+' '+m.artifact).join('\n')),r.packetSha256);
  verifyPacket(r.maps);
  r.maps[0].artifact='a'.repeat(64);
  assert.throws(()=>verifyPacket(r.maps),/packet_changed/);
});
