import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {parseSource,replaySharedPlayerMap} from '../../../packages/ingestion/dist/index.js';
import {digest} from './store.mjs';
import {feedCycle,policy,pointer,candidate,exposure} from './feed.mjs';
const now='2026-01-03T00:00:00.000Z';
const catalogue={format:'descriptive-feed-catalogue-v1',sourceArtifactSha256:'a'.repeat(64),
 leagueSource:{provider:'opendota',endpoint:'/leagues',fetchedAt:now,payloadSha256:'b'.repeat(64)},
 heroSource:{provider:'opendota',endpoint:'/heroes',fetchedAt:now,payloadSha256:'c'.repeat(64)},
 leagues:[{id:'2',tier:'professional'}],heroIds:Array.from({length:10},(_,i)=>i+1)};
function record(id='9001',change=()=>{},fetchedAt='2026-01-02T00:00:00.000Z'){
 const raw={match_id:id,leagueid:'2',start_time:1767225600,duration:60,radiant_win:true,lobby_type:1,
 radiant_team_id:'11',dire_team_id:'12',
 players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:128+i-5,account_id:String(1001+i),hero_id:i+1}))};
 change(raw);const text=JSON.stringify(raw);
 const {projection}=parseSource({rawBody:text,source:{provider:'opendota',endpoint:'/matches/'+id,
  adapterVersion:'opendota-projection-replay-v1',payloadSha256:digest(text),fetchedAt,knownAt:null}},id);
 const body=Buffer.from(JSON.stringify({format:'shared-player-map-v1',matchId:id,fetchedAt,originalSha256:digest(text),projection}));
 const sha256=digest(body),entry=Buffer.from('player-map-v1/'+id.padStart(19,'0')+'/'+fetchedAt+'/'+sha256);
 return {payload:{sha256,body},entry:{sha256:digest(entry),body:entry}};
}
function exposed(ids){
 const snapshot_text=JSON.stringify({format:'research-exposure-snapshot-v1',producer:'series-review',inventory:{mapIds:ids}});
 return {snapshot_text,sha256:digest(snapshot_text)};
}
test('feed validates hashes, pro catalogue, exact slots, account/hero identity and clocks',()=>{
 const r=record(),p=pointer(r.entry),c=policy(catalogue);
 assert.equal(candidate(p,r.payload,c,now).status,'valid');
 const noOrganization=record('9001',m=>{delete m.radiant_team_id;delete m.dire_team_id;});
 assert.equal(candidate(pointer(noOrganization.entry),noOrganization.payload,c,now).status,'valid');
 assert.equal(replaySharedPlayerMap(JSON.parse(r.payload.body),p.id).source.fetchedAt,p.fetchedAt);
 assert.throws(()=>pointer({...r.entry,sha256:'f'.repeat(64)}),/digest/);
 assert.throws(()=>candidate(p,{...r.payload,sha256:'f'.repeat(64)},c,now),/digest/);
 assert.throws(()=>candidate(p,r.payload,c,'2025-01-01T00:00:00.000Z'),/future/);
 for(const change of [m=>m.players[0].player_slot=128,m=>m.players[0].account_id='1002',
  m=>m.players[0].hero_id=2,m=>m.lobby_type=0,m=>m.radiant_team_id='12',m=>m.duration=200000]){
  const bad=record('9001',change);assert.throws(()=>candidate(pointer(bad.entry),bad.payload,c,now));
  // Team equality is an additional descriptive guard beyond the shared format.
  if(JSON.parse(bad.payload.body).projection.radiant_team_id!=='12')assert.throws(()=>replaySharedPlayerMap(JSON.parse(bad.payload.body),'9001'));
 }
 const unknown=record('9001',m=>m.leagueid='3');
 assert.equal(candidate(pointer(unknown.entry),unknown.payload,c,now).status,'unclassified');
 const missingHero=record('9001',m=>m.players[0].hero_id=99);
 assert.equal(candidate(pointer(missingHero.entry),missingHero.payload,c,now).status,'unclassified');
 const corrupted=exposed(['9001']);corrupted.sha256='f'.repeat(64);assert.throws(()=>exposure(corrupted),/digest/);
 assert.throws(()=>exposure(exposed(['9001','9001'])),/duplicate/);
});
test('bounded PostgreSQL feed gates unread payloads by exposure, resumes, quarantines conflicts and rolls back',async()=>{
 const base=process.env.TEST_DATABASE_URL;assert(base,'TEST_DATABASE_URL required');
 const admin=createDatabase(base),suffix=randomBytes(8).toString('hex'),name='codex_descriptive_'+suffix,registryName='codex_feed_'+suffix;
 const url=new URL(base),registryUrl=new URL(base);url.pathname='/'+name;registryUrl.pathname='/'+registryName;
 let db,src;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);await sql`CREATE DATABASE ${sql.id(registryName)}`.execute(admin);
  db=createDatabase(url.href);src=createDatabase(registryUrl.href);
  for(const file of ['schema.sql','feed-schema.sql'])await sql.raw(await readFile(new URL(file,import.meta.url),'utf8')).execute(db);
  await sql`CREATE TABLE research_artifacts(sha256 text PRIMARY KEY,body bytea NOT NULL);
   CREATE TABLE research_exposure_snapshots(sha256 text PRIMARY KEY,recorded_at timestamptz NOT NULL DEFAULT now(),snapshot_text text NOT NULL)`.execute(src);
  await sql.raw(await readFile(new URL('./registry-view.sql',import.meta.url),'utf8')).execute(src);
  async function publish(r){for(const x of [r.payload,r.entry])await sql`INSERT INTO research_artifacts VALUES(${x.sha256},${x.body}) ON CONFLICT DO NOTHING`.execute(src);}
  async function expose(ids){const x=exposed(ids);await sql`INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES(${x.sha256},${x.snapshot_text})`.execute(src);}
  const a=record(),b=record('9002'),unseen=record('9003');
  await publish(a);await publish(b);await publish(unseen);await expose(['9001','9002']);
  const first=await feedCycle(db,src,catalogue,{limit:1,now});assert.equal(first.processed,1);assert.equal(first.remainingRevisions,1);assert.equal(first.awaitingExposureRevisions,1);
  assert.equal(first.rows[0].status,'imported');
  const second=await feedCycle(db,src,catalogue,{limit:1,now});assert.equal(second.processed,1);assert.equal(second.maps,2);
  assert.equal((await feedCycle(db,src,catalogue,{now})).processed,0);
  assert.equal((await sql`SELECT count(*)::int n FROM matches WHERE id=9003`.execute(db)).rows[0].n,0);
  assert.equal((await sql`SELECT count(*)::int n FROM replay_patch_lookup`.execute(db)).rows[0].n,0);
  assert.equal((await sql`SELECT count(*)::int n FROM reviewed_map_patch`.execute(db)).rows[0].n,0);
  await expose(['9003']);assert.equal((await feedCycle(db,src,catalogue,{now})).maps,3);
  const revised=record('9001',m=>m.radiant_win=false,'2026-01-02T01:00:00.000Z');await publish(revised);
  assert.equal((await feedCycle(db,src,catalogue,{now})).rows[0].status,'conflict');
  const old=(await sql`SELECT radiant_win,ingest_state FROM matches WHERE id=9001`.execute(db)).rows[0];
  assert.deepEqual(old,{radiant_win:true,ingest_state:'conflict'});
  await publish(record('9002',()=>{},'2026-01-02T02:00:00.000Z'));
  assert.equal((await feedCycle(db,src,catalogue,{now})).rows[0].status,'existing');
  const corrupt=record('9004');corrupt.payload.body=Buffer.from('{}');await publish(corrupt);await expose(['9004']);
  assert.equal((await feedCycle(db,src,catalogue,{now})).rows[0].status,'rejected');
  const unclassified=record('9005',m=>m.leagueid='3');await publish(unclassified);await expose(['9005']);
  assert.equal((await feedCycle(db,src,catalogue,{now})).rows[0].status,'unclassified');
  const updated=structuredClone(catalogue);updated.leagues.push({id:'3',tier:'professional'});
  const rechecked=await feedCycle(db,src,updated,{now});
  assert(rechecked.rows.some(r=>r.id==='9005'&&r.status==='imported'));
  assert.equal((await sql`SELECT count(*)::int n FROM matches`.execute(db)).rows[0].n,4);
  await publish(record('9006'));await expose(['9006']);
  await sql`ALTER TABLE descriptive_feed_cycles ADD CONSTRAINT force_failure CHECK(false) NOT VALID`.execute(db);
  await assert.rejects(feedCycle(db,src,catalogue,{now}));
  assert.equal((await sql`SELECT count(*)::int n FROM matches WHERE id=9006`.execute(db)).rows[0].n,0);
  await sql`ALTER TABLE descriptive_feed_cycles DROP CONSTRAINT force_failure`.execute(db);
  assert.equal((await feedCycle(db,src,catalogue,{now})).rows[0].status,'imported');
  await sql.raw(await readFile(new URL('./valve-schema.sql',import.meta.url),'utf8')).execute(db);
  await sql`INSERT INTO descriptive_valve_batches VALUES(repeat('d',64),now(),'synthetic')`.execute(db);
  await sql`INSERT INTO descriptive_valve_receipts(match_id,batch_sha256,provider,status,fetched_at,payload_sha256,source_url,raw_body)
   VALUES(9006,repeat('d',64),'valve','accepted','2026-01-02',repeat('e',64),'synthetic','{}')`.execute(db);
  await sql`DELETE FROM provider_ingest_receipts WHERE canonical_match_id=9006`.execute(db);
  await publish(record('9006',()=>{},'2026-01-02T03:00:00.000Z'));
  assert.equal((await feedCycle(db,src,catalogue,{now})).rows[0].status,'existing');
  assert.equal((await sql`SELECT ingest_state FROM matches WHERE id=9006`.execute(db)).rows[0].ingest_state,'accepted');
  assert.equal((await sql`SELECT count(*)::int n FROM provider_ingest_receipts WHERE canonical_match_id=9006`.execute(db)).rows[0].n,1);
  await db.transaction().execute(async tx=>{
   await sql`SELECT pg_advisory_xact_lock(20635,743)`.execute(tx);
   assert.equal((await feedCycle(db,src,catalogue,{now})).status,'busy');
  });
  await assert.rejects(feedCycle(admin,src,catalogue,{now}),/wrong_destination/);
 }finally{
  await db?.destroy();await src?.destroy();
  await sql`DROP DATABASE IF EXISTS ${sql.id(name)} WITH (FORCE)`.execute(admin);
  await sql`DROP DATABASE IF EXISTS ${sql.id(registryName)} WITH (FORCE)`.execute(admin);await admin.destroy();
 }
});
