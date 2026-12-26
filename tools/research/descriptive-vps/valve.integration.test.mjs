import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {digest} from './store.mjs';
import {validateValveBatch,importValveBatch} from './valve.mjs';
const now='2026-01-03T00:00:00.000Z',fetched='2026-01-02T00:00:00.000Z';
function fixture(change=()=>{}){
 const m={match_id:9001,start_time:1767225600,duration:60,lobby_type:1,match_outcome:2,
  tourney:{league_id:2,radiant_team_id:11,dire_team_id:12},
  players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:128+i-5,team_number:i<5?0:1,account_id:1001+i,hero_id:i+1}))};
 change(m);
 const body=JSON.stringify(m),rawBody=JSON.stringify({format:'descriptive-valve-receipts-v1',items:[{
  receipt:{kind:'map',url:'https://www.dota2.com/webapi/IDOTA2DPC/GetLeagueMatchMinimal/v001?league_id=2&match_id=9001',
   fetchedAt:fetched,httpStatus:200,error:null,bodySha256:digest(body)},rawBody:body}]});
 const obs=(endpoint,rows)=>{const rawBody=JSON.stringify(rows);return {rawBody,source:{provider:'opendota',endpoint,fetchedAt:fetched,payloadSha256:digest(rawBody)}};};
 const summary=obs('/leagues/2/matches',[{match_id:9001,leagueid:2,start_time:1767225600,duration:60,radiant_win:true,radiant_team_id:11,dire_team_id:12}]);
 return {format:'descriptive-valve-batch-v1',leagueId:'2',archive:{rawBody,sha256:digest(rawBody)},
  finalPage:{status:'captured',...summary.source,rawBody:summary.rawBody},
  leagues:obs('/leagues',[{leagueid:2,tier:'professional'},{leagueid:3,tier:null}]),
  heroes:obs('/heroes',Array.from({length:10},(_,i)=>({id:i+1})))};
}
test('Valve protocols require complete native slots, catalogue, hashes, clocks and cross-provider result agreement',()=>{
 assert.equal(validateValveBatch(fixture(),now).maps.length,1);
 for(const change of [
  m=>m.match_id=9002,m=>m.match_outcome=3,m=>m.duration=0,m=>m.duration=86400,m=>m.lobby_type=0,
  m=>m.players[0].account_id=1002,m=>m.players[0].account_id=4294967296,m=>m.players[0].hero_id=2,
  m=>m.players[0].hero_id=99,m=>m.players[0].player_slot=128,m=>m.players[0].team_number=1,
  m=>m.tourney.league_id=3,m=>m.tourney.radiant_team_id=12,m=>m.start_time+=1,
  m=>m.synthetic=true,m=>m._fixture='synthetic',
 ])assert.throws(()=>validateValveBatch(fixture(change),now));
 for(const change of [b=>b.archive.sha256='f'.repeat(64),b=>b.finalPage.payloadSha256='f'.repeat(64),
  b=>b.leagues.source.payloadSha256='f'.repeat(64),b=>b.finalPage.fetchedAt='2027-01-01T00:00:00.000Z',
  b=>b.leagueId='3',b=>b.heroes.source.endpoint='/players/1/heroes']){
  const b=fixture();change(b);assert.throws(()=>validateValveBatch(b,now));
 }
 const duplicate=fixture(),archive=JSON.parse(duplicate.archive.rawBody);archive.items.push(archive.items[0]);
 duplicate.archive.rawBody=JSON.stringify(archive);duplicate.archive.sha256=digest(duplicate.archive.rawBody);
 assert.throws(()=>validateValveBatch(duplicate,now),/duplicate_map/);
 const unreviewed=fixture();unreviewed.valveReview='f'.repeat(64);
 assert.throws(()=>validateValveBatch(unreviewed,now),/unknown_valve_review/);
 const repeatedLeague=fixture(),leagues=JSON.parse(repeatedLeague.leagues.rawBody);leagues.push(leagues[0]);
 repeatedLeague.leagues.rawBody=JSON.stringify(leagues);repeatedLeague.leagues.source.payloadSha256=digest(repeatedLeague.leagues.rawBody);
 assert.throws(()=>validateValveBatch(repeatedLeague,now),/duplicate_league/);
});
test('dedicated Valve import is exposure-gated, atomic, idempotent and preserves other-provider evidence',async()=>{
 const base=process.env.TEST_DATABASE_URL;assert(base,'TEST_DATABASE_URL required');
 const admin=createDatabase(base),name='codex_descriptive_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);db=createDatabase(url.href);
  for(const name of ['schema.sql','feed-schema.sql','valve-schema.sql'])await sql.raw(await readFile(new URL(name,import.meta.url),'utf8')).execute(db);
  await assert.rejects(importValveBatch(db,fixture(),{now}),/undisclosed_map/);
  assert.equal((await sql`SELECT count(*)::int n FROM matches`.execute(db)).rows[0].n,0);
  await sql`INSERT INTO descriptive_feed_exposures VALUES(repeat('a',64),now(),1)`.execute(db);
  await sql`INSERT INTO descriptive_feed_allowed_maps VALUES(9001,repeat('a',64))`.execute(db);
  const first=await importValveBatch(db,fixture(),{now});assert.equal(first.imported,1);
  assert.equal((await importValveBatch(db,fixture(),{now})).existing,1);
  assert.equal((await sql`SELECT count(*)::int n FROM provider_ingest_receipts`.execute(db)).rows[0].n,0);
  await sql`INSERT INTO provider_ingest_receipts(provider,provider_match_id,canonical_match_id,status,fetched_at,payload_sha256,source_payload)
   VALUES('opendota','9001',9001,'accepted',${fetched},repeat('b',64),'{}')`.execute(db);
  assert.equal((await importValveBatch(db,fixture(),{now})).existing,1);
  assert.deepEqual((await sql`SELECT source_payload FROM provider_ingest_receipts`.execute(db)).rows,[{source_payload:{}}]);
  await sql`UPDATE matches SET radiant_win=false WHERE id=9001`.execute(db);
  await assert.rejects(importValveBatch(db,fixture(),{now}),/canonical_conflict/);
  assert.equal((await sql`SELECT radiant_win FROM matches WHERE id=9001`.execute(db)).rows[0].radiant_win,false);
  await sql`UPDATE matches SET radiant_win=true WHERE id=9001`.execute(db);
  await sql`DELETE FROM descriptive_valve_receipts`.execute(db);
  await sql`DELETE FROM descriptive_valve_batches`.execute(db);
  await sql`DELETE FROM provider_ingest_receipts`.execute(db);
  await sql`DELETE FROM match_players`.execute(db);await sql`DELETE FROM matches`.execute(db);
  await sql`ALTER TABLE descriptive_valve_receipts ADD CONSTRAINT force_failure CHECK(false) NOT VALID`.execute(db);
  await assert.rejects(importValveBatch(db,fixture(),{now}));
  assert.equal((await sql`SELECT count(*)::int n FROM matches`.execute(db)).rows[0].n,0);
  assert.equal((await sql`SELECT count(*)::int n FROM descriptive_valve_batches`.execute(db)).rows[0].n,0);
  await assert.rejects(importValveBatch(admin,fixture(),{now}),/wrong_destination/);
 }finally{await db?.destroy();await sql`DROP DATABASE IF EXISTS ${sql.id(name)} WITH (FORCE)`.execute(admin);await admin.destroy();}
});
