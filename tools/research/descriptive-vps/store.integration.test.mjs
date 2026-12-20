import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {parseSource} from '../../../packages/ingestion/dist/index.js';
import {validateSnapshot,digest,importSnapshot,verifySnapshot} from './store.mjs';
import {cycle} from './cycle.mjs';
import {collectNextReplayPatch} from '../../../apps/worker/dist/replay-patch.js';
import {reviewNextServerPatch} from '../../../apps/worker/dist/server-patch-review.js';
function fixture(){
 const at='2026-01-01T04:00:00.000Z',fetched='2026-01-01T02:00:00.000Z',reviewed='2026-01-01T03:00:00.000Z';
 const raw=JSON.stringify({match_id:9001,leagueid:2,start_time:1767225600,duration:60,radiant_win:true,
 players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:128+i-5,account_id:1001+i,hero_id:i+1}))});
 const {projection}=parseSource({rawBody:raw,source:{provider:'opendota',endpoint:'/matches/9001',adapterVersion:'opendota-projection-replay-v1',payloadSha256:digest(raw),fetchedAt:fetched,knownAt:null}},'9001');
 const ref='SteamTracking/GameTracking-Dota2@'+'a'.repeat(40);
 return {format:'descriptive-archive-v1',exportedAt:at,leagueId:'2',replayRunSha256:'a'.repeat(64),
 headerReads:[{source:'http://replay1.valve.net/570/9001_1.dem.bz2',version:12345,sha:'a'.repeat(64),recordedAt:fetched}],
 tables:{matches:[{id:'9001',started_at:'2026-01-01T00:00:00.000Z',duration_seconds:60,radiant_win:true,is_pro:true,ingest_state:'accepted',patch_id:null}],
 match_players:Array.from({length:10},(_,i)=>({match_id:'9001',player_slot:i<5?i:128+i-5,source_account_id:String(1001+i),hero_id:i+1})),
 provider_ingest_receipts:[{provider:'opendota',provider_match_id:'9001',canonical_match_id:'9001',status:'accepted',fetched_at:fetched,payload_sha256:digest(raw),source_payload:projection}],
 reviewed_server_patch:[{server_version:12345,patch_label:'Synthetic',evidence_ref:ref}],
 replay_patch_lookup:[{match_id:'9001',cluster:1,salt:'1',attempts:1,next_check_at:at,provider_blocked_until:null,status:'header_read',server_version:12345,header_sha256:'a'.repeat(64),fetched_at:fetched}],
 reviewed_map_patch:[{match_id:'9001',patch_label:'Synthetic',server_version:12345,header_sha256:'a'.repeat(64),reviewed_at:reviewed,evidence_ref:'replay_patch_lookup/9001 '+ref}],
 server_patch_archive_checks:[]}};
}
test('snapshot rejects unknown fields, wrong slots/results, cross-map links and changed replay evidence',()=>{
 const value=fixture();assert.equal(validateSnapshot(value).tables.matches.length,1);
 for(const change of [
  b=>b.password='secret sentinel',b=>b.tables.matches[0].radiant_win=false,
  b=>b.tables.match_players[0].source_account_id='2',b=>b.tables.match_players[0].player_slot=128,
  b=>b.tables.reviewed_map_patch[0].header_sha256='b'.repeat(64),
  b=>b.tables.header='unexpected',b=>b.tables.replay_patch_lookup[0].salt='2',
  b=>b.tables.reviewed_map_patch[0].reviewed_at='2027-01-01T00:00:00.000Z',
  b=>b.tables.matches.push({...b.tables.matches[0]}),
  b=>b.headerReads.push({...b.headerReads[0]}),
  b=>b.tables.reviewed_server_patch.push({server_version:555,patch_label:'foreign',evidence_ref:'SteamTracking/GameTracking-Dota2@'+'a'.repeat(40)}),
 ]){const b=structuredClone(value);change(b);assert.throws(()=>validateSnapshot(b));}
});
test('dedicated PostgreSQL restore is atomic and repeatable; runtime processes pending work without changing maps',async()=>{
 const base=process.env.TEST_DATABASE_URL;assert(base,'TEST_DATABASE_URL is required');
 const admin=createDatabase(base),name='codex_descriptive_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;
 let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);db=createDatabase(url.href);
  await sql.raw(await readFile(new URL('./schema.sql',import.meta.url),'utf8')).execute(db);
  const b=fixture();assert.equal((await importSnapshot(db,b)).status,'imported');
  assert.equal((await importSnapshot(db,b)).status,'unchanged');
  assert.equal((await verifySnapshot(db,b)).status,'verified');
  const corrupt=structuredClone(b);corrupt.tables.matches[0].started_at='2026-01-02T00:00:00.000Z';
  await assert.rejects(importSnapshot(db,corrupt));
  await sql`UPDATE matches SET radiant_win=false WHERE id=9001`.execute(db);
  await assert.rejects(importSnapshot(db,b),/conflict_matches/);
  await assert.rejects(verifySnapshot(db,b),/conflict_matches/);
  await sql`UPDATE matches SET radiant_win=true WHERE id=9001`.execute(db);
  assert.equal((await sql`SELECT count(*)::int n FROM descriptive_archive_batches`.execute(db)).rows[0].n,1);
  const conflict=fixture();conflict.tables.matches[0].id='9002';
  for(const name of ['match_players','replay_patch_lookup','reviewed_map_patch'])for(const row of conflict.tables[name])row.match_id='9002';
  const receipt=conflict.tables.provider_ingest_receipts[0];receipt.provider_match_id='9002';receipt.canonical_match_id='9002';receipt.source_payload.match_id='9002';
  conflict.headerReads[0].source=conflict.headerReads[0].source.replace('9001_','9002_');
  conflict.tables.reviewed_map_patch[0].evidence_ref=conflict.tables.reviewed_map_patch[0].evidence_ref.replace('/9001 ','/9002 ');
  conflict.tables.reviewed_map_patch[0].patch_label='Conflict';conflict.tables.reviewed_server_patch[0].patch_label='Conflict';
  await assert.rejects(importSnapshot(db,conflict),/conflict_reviewed_server_patch/);
  assert.equal((await sql`SELECT count(*)::int n FROM matches`.execute(db)).rows[0].n,1);
  const locator=fixture();locator.tables.replay_patch_lookup[0].salt='2';locator.headerReads[0].source=locator.headerReads[0].source.replace('_1.dem','_2.dem');
  await assert.rejects(importSnapshot(db,locator),/conflict_replay_patch_lookup/);
  const idle=await cycle(db,{review:d=>reviewNextServerPatch(d,()=>{throw Error('unexpected network');}),collect:d=>collectNextReplayPatch(d,()=>{throw Error('unexpected network');})});
  assert.equal(idle.replay,'idle');assert.equal(idle.build,'idle');
  await sql`DELETE FROM reviewed_map_patch WHERE match_id=9001`.execute(db);
  await sql`UPDATE replay_patch_lookup SET status='pending',server_version=NULL,header_sha256=NULL,fetched_at=NULL,next_check_at=now() WHERE match_id=9001`.execute(db);
  let downloads=0;
  const done=await cycle(db,{review:d=>reviewNextServerPatch(d,()=>{throw Error('unexpected build lookup');}),
   collect:d=>collectNextReplayPatch(d,async()=>{downloads++;return {version:12345,sha:'a'.repeat(64)};})});
  assert.equal(done.replay,'confirmed');assert.equal(downloads,1);assert.equal(done.maps,1);assert.equal(done.reviewed,1);
  assert.equal((await sql`SELECT radiant_win FROM matches WHERE id=9001`.execute(db)).rows[0].radiant_win,true);
  await assert.rejects(importSnapshot(admin,b),/wrong_destination/);
 }finally{
  await db?.destroy();await sql`DROP DATABASE IF EXISTS ${sql.id(name)} WITH (FORCE)`.execute(admin);await admin.destroy();
 }
});
