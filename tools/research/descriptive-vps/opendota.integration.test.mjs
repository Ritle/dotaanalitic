import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {parseSource} from '../../../packages/ingestion/dist/index.js';
import {digest} from './store.mjs';
import {cycle} from './cycle.mjs';
import {validateOpenDotaBatch,importOpenDotaBatch} from './opendota.mjs';
const now='2026-01-03T00:00:00.000Z',fetched='2026-01-02T00:00:00.000Z';
const encode=x=>Buffer.from(JSON.stringify(x));
function obs(endpoint,data){
 const rawBody=JSON.stringify(data);return {rawBody,source:{provider:'opendota',endpoint,adapterVersion:'synthetic',fetchedAt:fetched,knownAt:null,payloadSha256:digest(rawBody),
 attempts:1,rateLimitRemaining:{minute:null,day:null,month:null}}};
}
function fixture(ids=['9001','9002']){
 const maps=ids.map(id=>({id,observation:obs('/matches/'+id,{match_id:id,leagueid:'2',start_time:1767225600,duration:60,radiant_win:true,lobby_type:1,
  radiant_team_id:'11',dire_team_id:'12',cluster:1,replay_salt:1,replay_url:'http://replay1.valve.net/570/'+id+'_1.dem.bz2',
  chat:[{text:'synthetic-private-chat-sentinel'}],players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:128+i-5,account_id:String(1001+i),hero_id:i+1}))})}));
 const summary=obs('/leagues/2/matches',ids.map(id=>({match_id:id,leagueid:'2',start_time:1767225600,duration:60,radiant_win:true,radiant_team_id:'11',dire_team_id:'12'})));
 return {format:'descriptive-opendota-batch-v1',leagueId:'2',maps,leagues:obs('/leagues',[{leagueid:2,tier:'professional'}]),
  heroes:obs('/heroes',Array.from({length:10},(_,i)=>({id:i+1}))),finalPage:{status:'captured',...summary.source,rawBody:summary.rawBody}};
}
function rewrite(o,change){const data=JSON.parse(o.rawBody);change(data);o.rawBody=JSON.stringify(data);o.source.payloadSha256=digest(o.rawBody);}
test('raw source preserves provenance, verifies catalogue/summary and uses only validated replay locators',()=>{
 const b=fixture(),v=validateOpenDotaBatch(encode(b),now);
 assert.equal(v.maps.length,2);assert.equal(v.maps[0].replay.salt,1);
 assert.deepEqual(v.maps[0].replay,parseSource(b.maps[0].observation,'9001').replay);
 assert(!JSON.stringify(v.manifest).includes('synthetic-private-chat-sentinel'));
 for(const change of [
  b=>b.maps[0].observation.source.payloadSha256='f'.repeat(64),b=>b.maps[0].observation.source.endpoint='/matches/9999',
  b=>b.maps[0].observation.source.knownAt=fetched,b=>b.maps[0].observation.source.fetchedAt='2027-01-01T00:00:00.000Z',
  b=>b.maps.push(b.maps[0]),b=>b.finalPage.payloadSha256='a'.repeat(64),
  b=>rewrite(b.leagues,x=>x[0].tier='amateur'),b=>rewrite(b.leagues,x=>x.push(x[0])),
  b=>rewrite(b.heroes,x=>x.pop()),b=>rewrite(b.maps[0].observation,x=>x.synthetic=true),
  b=>rewrite(b.maps[0].observation,x=>x.radiant_win=false),b=>rewrite(b.maps[0].observation,x=>x.players[0].account_id='1002'),
  b=>rewrite(b.maps[0].observation,x=>x.players[0].hero_id=2),b=>rewrite(b.maps[0].observation,x=>x.players[0].player_slot=128),
  b=>rewrite(b.maps[0].observation,x=>x.duration=86400),
 ]){const b=fixture();change(b);assert.throws(()=>validateOpenDotaBatch(encode(b),now));}
 const badUrl=fixture();rewrite(badUrl.maps[0].observation,x=>x.replay_url='http://127.0.0.1/private');
 assert.equal(validateOpenDotaBatch(encode(badUrl),now).maps[0].replay,null);
 const absent=fixture();rewrite(absent.maps[0].observation,x=>{delete x.cluster;delete x.replay_salt;delete x.replay_url;});
 assert.equal(validateOpenDotaBatch(encode(absent),now).maps[0].replay,null);
});
test('unknown organizations on other league maps do not block a verified map, while selected summary conflicts still fail',()=>{
 const b=fixture(['9001']);
 const summaries=JSON.parse(b.finalPage.rawBody);
 summaries.push({...summaries[0],match_id:'9002',radiant_team_id:null,dire_team_id:null});
 b.finalPage.rawBody=JSON.stringify(summaries);b.finalPage.payloadSha256=digest(b.finalPage.rawBody);
 const result=validateOpenDotaBatch(encode(b),now);
 assert.equal(result.maps.length,1);assert.equal(result.manifest.summaryMaps,2);
 for(const field of ['radiant_team_id','dire_team_id']){
  const changed=structuredClone(b),rows=JSON.parse(changed.finalPage.rawBody);rows[0][field]=null;
  changed.finalPage.rawBody=JSON.stringify(rows);changed.finalPage.payloadSha256=digest(changed.finalPage.rawBody);
  assert.throws(()=>validateOpenDotaBatch(encode(changed),now),/summary_conflict/);
 }
});
test('China replays require an exact source URL and original numeric binding',()=>{
 const b=fixture(['9001']);
 rewrite(b.maps[0].observation,x=>{x.cluster=413;x.replay_url='http://replay413.dota2.com.cn/570/9001_1.dem.bz2';});
 const v=validateOpenDotaBatch(encode(b),now);
 assert.deepEqual(v.maps[0].replay,{cluster:413,salt:1,host:'replay413.dota2.com.cn'});
 for(const change of [
  x=>x.cluster=414,x=>x.replay_salt=2,x=>x.replay_url+='?x=1',
  x=>x.replay_url=x.replay_url.replace('9001','9002'),
  x=>x.replay_url=x.replay_url.replace('.cn/','.cn.example/'),
  x=>x.replay_url=x.replay_url.replace('.cn/','.cn@localhost/'),
  x=>x.replay_url=x.replay_url.replace('413','414'),
  x=>x.replay_url=x.replay_url.replace('http:','https:'),
 ]){
  const copy=structuredClone(b);rewrite(copy.maps[0].observation,change);
  assert.equal(validateOpenDotaBatch(encode(copy),now).maps[0].replay,null);
 }
});
test('legacy China packet recovers only missing jobs, preserves manifests and routes cluster 413 by actual origin',async()=>{
 const base=process.env.TEST_DATABASE_URL;assert(base,'TEST_DATABASE_URL required');
 const admin=createDatabase(base),name='codex_descriptive_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);db=createDatabase(url.href);
  for(const file of ['schema.sql','feed-schema.sql','opendota-schema.sql','replay-origin.sql'])
   await sql.raw(await readFile(new URL(file,import.meta.url),'utf8')).execute(db);
  await sql`INSERT INTO descriptive_feed_exposures VALUES(repeat('a',64),now(),2)`.execute(db);
  await sql`INSERT INTO descriptive_feed_allowed_maps VALUES(9001,repeat('a',64)),(9002,repeat('a',64))`.execute(db);
  const b=fixture(),hosts=['replay413.dota2.com.cn','replay413.valve.net'];
  const urls=b.maps.map(({id,observation},i)=>{
   const url='http://'+hosts[i]+'/570/'+id+'_1.dem.bz2';
   rewrite(observation,x=>{x.cluster=413;x.replay_url=url;});return url;
  });
  const bytes=encode(b),{manifest}=validateOpenDotaBatch(bytes,now);
  const first=await importOpenDotaBatch(db,bytes,{now});
  assert.equal(first.queued,2);
  assert.deepEqual((await sql`SELECT match_id::text,host,packet_sha256,payload_sha256 FROM descriptive_replay_origins`.execute(db)).rows,
   [{match_id:'9001',host:hosts[0],packet_sha256:digest(bytes),payload_sha256:b.maps[0].observation.source.payloadSha256}]);
  // Restore pre-upgrade state: only the Valve job existed, and it was already retried.
  await sql`DELETE FROM descriptive_replay_origins WHERE match_id=9001`.execute(db);
  await sql`DELETE FROM replay_patch_lookup WHERE match_id=9001`.execute(db);
  await sql`UPDATE replay_patch_lookup SET attempts=1,status='retry' WHERE match_id=9002`.execute(db);
  manifest.maps[0].replay=null;
  const before=JSON.stringify(manifest);
  await sql`UPDATE descriptive_opendota_batches SET manifest_text=${before}`.execute(db);
  const restored=await importOpenDotaBatch(db,bytes,{now});
  assert.deepEqual([restored.imported,restored.existing,restored.queued],[0,2,1]);
  assert.equal((await sql`SELECT manifest_text FROM descriptive_opendota_batches`.execute(db)).rows[0].manifest_text,before);
  const reads=[];
  const options={review:async()=>'idle',read:async url=>{reads.push(url);return {version:12345,sha:'a'.repeat(64)};}};
  for(let i=0;i<2;i++)assert.equal((await cycle(db,options)).replay,'header_read');
  assert.deepEqual(reads,urls);
  assert.equal((await importOpenDotaBatch(db,bytes,{now})).queued,0);
  assert.equal((await cycle(db,options)).replay,'idle');
  assert.equal(reads.length,2);
  assert.deepEqual((await sql`SELECT attempts FROM replay_patch_lookup ORDER BY match_id`.execute(db)).rows.map(x=>x.attempts),[1,2]);
  for(const i of [0,1]){
   const changed=structuredClone(b);
   rewrite(changed.maps[i].observation,x=>x.replay_url=x.replay_url.replace(hosts[i],hosts[1-i]));
   await assert.rejects(importOpenDotaBatch(db,encode(changed),{now}),/origin_conflict/);
  }
  await sql`UPDATE descriptive_opendota_batches SET manifest_text=${before+' '}`.execute(db);
  await assert.rejects(importOpenDotaBatch(db,bytes,{now}),/manifest_conflict/);
 }finally{await db?.destroy();await sql`DROP DATABASE IF EXISTS ${sql.id(name)} WITH (FORCE)`.execute(admin);await admin.destroy();}
});
test('raw batch import is atomic, exposure-gated and never resets an advancing replay queue',async()=>{
 const base=process.env.TEST_DATABASE_URL;assert(base,'TEST_DATABASE_URL required');
 const admin=createDatabase(base),name='codex_descriptive_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);db=createDatabase(url.href);
  for(const name of ['schema.sql','feed-schema.sql','opendota-schema.sql','replay-origin.sql'])await sql.raw(await readFile(new URL(name,import.meta.url),'utf8')).execute(db);
  const bytes=encode(fixture());
  await assert.rejects(importOpenDotaBatch(db,bytes,{now}),/undisclosed_map/);
  await sql`INSERT INTO descriptive_feed_exposures VALUES(repeat('a',64),now(),3)`.execute(db);
  await sql`INSERT INTO descriptive_feed_allowed_maps VALUES(9001,repeat('a',64)),(9002,repeat('a',64)),(9003,repeat('a',64))`.execute(db);
  const first=await importOpenDotaBatch(db,bytes,{now});
  assert.deepEqual([first.imported,first.existing,first.queued],[2,0,2]);
  assert.equal((await sql`SELECT count(*)::int n FROM matches WHERE patch_id IS NULL`.execute(db)).rows[0].n,2);
  assert(!JSON.stringify((await sql`SELECT source_payload FROM provider_ingest_receipts`.execute(db)).rows).includes('synthetic-private-chat-sentinel'));
  const manifest=(await sql`SELECT manifest_text FROM descriptive_opendota_batches`.execute(db)).rows[0].manifest_text;
  assert(!manifest.includes('synthetic-private-chat-sentinel'));
  await sql`UPDATE replay_patch_lookup SET attempts=3,status='retry',next_check_at='2026-02-01T00:00:00Z' WHERE match_id=9001`.execute(db);
  const repeat=await importOpenDotaBatch(db,bytes,{now});assert.deepEqual([repeat.imported,repeat.existing,repeat.queued],[0,2,0]);
  const queue=(await sql`SELECT attempts,status,next_check_at FROM replay_patch_lookup WHERE match_id=9001`.execute(db)).rows[0];
  assert.deepEqual(queue,{attempts:3,status:'retry',next_check_at:new Date('2026-02-01T00:00:00Z')});
  const locator=fixture();rewrite(locator.maps[0].observation,x=>{x.replay_salt=2;x.replay_url=x.replay_url.replace('_1.dem','_2.dem');});
  await assert.rejects(importOpenDotaBatch(db,encode(locator),{now}),/locator_conflict/);
  const conflict=fixture(['9003','9001']);rewrite(conflict.maps[1].observation,x=>x.radiant_win=false);
  const summaries=JSON.parse(conflict.finalPage.rawBody);summaries[1].radiant_win=false;
  conflict.finalPage.rawBody=JSON.stringify(summaries);conflict.finalPage.payloadSha256=digest(conflict.finalPage.rawBody);
  await assert.rejects(importOpenDotaBatch(db,encode(conflict),{now}),/canonical_conflict/);
  assert.equal((await sql`SELECT count(*)::int n FROM matches WHERE id=9003`.execute(db)).rows[0].n,0);
  assert.equal((await sql`SELECT count(*)::int n FROM replay_patch_lookup WHERE match_id=9003`.execute(db)).rows[0].n,0);
  assert.equal((await sql`SELECT ingest_state FROM matches WHERE id=9001`.execute(db)).rows[0].ingest_state,'accepted');
  assert.equal((await sql`SELECT count(*)::int n FROM descriptive_opendota_batches`.execute(db)).rows[0].n,1);
  await assert.rejects(importOpenDotaBatch(admin,bytes,{now}),/wrong_destination/);
 }finally{await db?.destroy();await sql`DROP DATABASE IF EXISTS ${sql.id(name)} WITH (FORCE)`.execute(admin);await admin.destroy();}
});
