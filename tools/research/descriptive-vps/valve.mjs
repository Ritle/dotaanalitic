import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {isDeepStrictEqual} from 'node:util';
import {sql} from '../../../packages/db/dist/index.js';
import {assertDestination,digest} from './store.mjs';
import {valveAdmission} from './reviewed-valve.mjs';
const {z}=createRequire(new URL('../../../apps/worker/package.json',import.meta.url))('zod');
const sha=z.string().regex(/^[0-9a-f]{64}$/),time=z.iso.datetime();
const id=z.union([z.number().int().positive().safe(),z.string().regex(/^[1-9]\d{0,18}$/)])
 .transform(String).refine(v=>BigInt(v)<=9223372036854775807n);
const account=id.refine(v=>BigInt(v)<=4294967295n);
const int=z.number().int().positive(),slot=z.union([z.literal(0),z.literal(1),z.literal(2),z.literal(3),z.literal(4),z.literal(128),z.literal(129),z.literal(130),z.literal(131),z.literal(132)]);
const raw=z.string().max(4194304);
function observation(input,endpoint,now){
 const o=z.object({rawBody:raw,source:z.object({provider:z.literal('opendota'),endpoint:z.literal(endpoint),
  fetchedAt:time,payloadSha256:sha})}).parse(input);
 assert.equal(digest(o.rawBody),o.source.payloadSha256,'catalogue_digest');
 assert(Date.parse(o.source.fetchedAt)<=Date.parse(now),'future_catalogue');
 return JSON.parse(o.rawBody);
}
export function validateValveBatch(input,now=new Date().toISOString()){
 time.parse(now);
 const b=z.object({format:z.literal('descriptive-valve-batch-v1'),leagueId:id,valveReview:sha.optional(),
  archive:z.object({rawBody:z.string().max(16777216),sha256:sha}).strict(),
  finalPage:z.object({status:z.literal('captured'),endpoint:z.string(),fetchedAt:time,payloadSha256:sha,rawBody:raw}).passthrough(),
  leagues:z.unknown(),heroes:z.unknown()}).strict().parse(input);
 assert.equal(digest(b.archive.rawBody),b.archive.sha256,'archive_digest');
 const source=z.object({format:z.literal('descriptive-valve-receipts-v1'),items:z.array(z.object({
  receipt:z.object({kind:z.literal('map'),url:z.string(),fetchedAt:time,httpStatus:z.literal(200),error:z.null(),bodySha256:sha}).passthrough(),
  rawBody:raw}).strict()).min(1).max(1000)}).strict().parse(JSON.parse(b.archive.rawBody));
 const leagues=z.array(z.object({leagueid:id,tier:z.string().nullable()})).parse(observation(b.leagues,'/leagues',now));
 assert.equal(new Set(leagues.map(l=>l.leagueid)).size,leagues.length,'duplicate_league');
 const league=leagues.find(l=>l.leagueid===b.leagueId),review=valveAdmission(b,league,source.items,now);
 assert(league&&(['premium','professional'].includes(league.tier)||review),'league_not_pro');
 const heroes=z.array(z.object({id:int})).parse(observation(b.heroes,'/heroes',now)).map(h=>h.id);
 assert.equal(new Set(heroes).size,heroes.length,'duplicate_hero_catalogue');
 const page=b.finalPage;
 assert.equal(page.endpoint,'/leagues/'+b.leagueId+'/matches','summary_endpoint');
 assert.equal(digest(page.rawBody),page.payloadSha256,'summary_digest');
 assert(Date.parse(page.fetchedAt)<=Date.parse(now),'future_summary');
 const summaries=z.array(z.object({match_id:id,leagueid:id,start_time:int,duration:int,radiant_win:z.boolean(),
  radiant_team_id:id,dire_team_id:id})).min(review?0:1).max(10000).parse(JSON.parse(page.rawBody));
 assert(summaries.every(m=>m.leagueid===b.leagueId),'summary_league');
 const index=new Map(summaries.map(m=>[m.match_id,m]));assert.equal(index.size,summaries.length,'duplicate_summary');
 const maps=source.items.map(({receipt:r,rawBody})=>{
  assert.equal(digest(rawBody),r.bodySha256,'map_digest');
  const original=JSON.parse(rawBody);
  assert(original&&typeof original==='object'&&!Array.isArray(original)&&original.synthetic!==true&&!('_fixture' in original),'synthetic_or_invalid_source');
  const m=z.object({match_id:id,start_time:int,duration:int,lobby_type:z.literal(1),match_outcome:z.union([z.literal(2),z.literal(3)]),
   tourney:z.object({league_id:id,radiant_team_id:id,dire_team_id:id}),
   players:z.array(z.object({account_id:account,hero_id:int,player_slot:slot,team_number:z.union([z.literal(0),z.literal(1)])})).length(10)}).parse(original);
  assert.equal(r.url,'https://www.dota2.com/webapi/IDOTA2DPC/GetLeagueMatchMinimal/v001?league_id='+b.leagueId+'&match_id='+m.match_id,'map_url');
  assert.equal(m.tourney.league_id,b.leagueId,'map_league');
  assert.notEqual(m.tourney.radiant_team_id,m.tourney.dire_team_id,'same_team');
  assert((m.start_time+m.duration)*1000<Date.parse(r.fetchedAt)&&Date.parse(r.fetchedAt)<=Date.parse(now),'map_clock');
  assert(new Set(m.players.map(p=>p.player_slot)).size===10&&new Set(m.players.map(p=>p.account_id)).size===10
   &&new Set(m.players.map(p=>p.hero_id)).size===10,'duplicate_participant');
  assert(m.players.every(p=>heroes.includes(p.hero_id)&&p.team_number===(p.player_slot<128?0:1)),'hero_or_side');
  const approved=review?.maps.find(x=>x.id===m.match_id);
  // A conflicting provider row is never replaced by the reviewed fallback.
  const s=index.get(m.match_id)??(approved?{start_time:Date.parse(approved.startedAt)/1000,duration:approved.duration,
   radiant_team_id:approved.radiantTeamId,dire_team_id:approved.direTeamId,radiant_win:approved.radiantWin}:null);
  assert(s&&s.start_time===m.start_time&&s.duration===m.duration&&s.radiant_team_id===m.tourney.radiant_team_id
   &&s.dire_team_id===m.tourney.dire_team_id&&s.radiant_win===(m.match_outcome===2),'provider_conflict');
  assert((m.start_time+m.duration)*1000<Date.parse(page.fetchedAt),'summary_clock');
  return {id:m.match_id,started_at:new Date(m.start_time*1000),duration_seconds:m.duration,radiant_win:s.radiant_win,
   players:[...m.players].sort((a,b)=>a.player_slot-b.player_slot).map(p=>({player_slot:p.player_slot,source_account_id:p.account_id,hero_id:p.hero_id})),
   fetchedAt:r.fetchedAt,url:r.url,rawBody,payloadSha256:r.bodySha256};
 });
 assert.equal(new Set(maps.map(m=>m.id)).size,maps.length,'duplicate_map');
 return {maps,leagueId:b.leagueId,summaryMaps:summaries.length,
  eligibility:review?{kind:'reviewed-valve',reviewSha256:b.valveReview,providerTier:league.tier,review}:null};
}
export async function importValveBatch(db,input,{now=new Date().toISOString()}={}){
 const batch=validateValveBatch(input,now);
 // Freeze the server-side review alongside the original provider responses.
 const text=JSON.stringify(batch.eligibility?{...input,eligibility:batch.eligibility}:input),sha256=digest(text);
 await assertDestination(db);
 return db.transaction().execute(async tx=>{
  // Serialize with the existing shared-map feed. Patch worker only edits evidence.
  await sql`SELECT pg_advisory_xact_lock(20635,743)`.execute(tx);
  const allowed=(await sql`SELECT match_id::text id FROM descriptive_feed_allowed_maps WHERE match_id=ANY(${batch.maps.map(m=>m.id)}::bigint[])`.execute(tx)).rows;
  assert.equal(allowed.length,batch.maps.length,'undisclosed_map');
  await sql`INSERT INTO descriptive_valve_batches(sha256,snapshot_text) VALUES(${sha256},${text}) ON CONFLICT DO NOTHING`.execute(tx);
  assert.equal((await sql`SELECT snapshot_text FROM descriptive_valve_batches WHERE sha256=${sha256}`.execute(tx)).rows[0].snapshot_text,text,'batch_conflict');
  let imported=0,existing=0;
  for(const m of batch.maps){
   const prior=(await sql`SELECT started_at,duration_seconds,radiant_win,is_pro,ingest_state FROM matches WHERE id=${m.id} FOR UPDATE`.execute(tx)).rows[0];
   if(prior){
    const players=(await sql`SELECT player_slot,source_account_id,hero_id FROM match_players WHERE match_id=${m.id} ORDER BY player_slot`.execute(tx)).rows;
    assert(prior.is_pro===true&&prior.ingest_state==='accepted'&&prior.started_at.getTime()===m.started_at.getTime()
     &&prior.duration_seconds===m.duration_seconds&&prior.radiant_win===m.radiant_win&&isDeepStrictEqual(players,m.players),'canonical_conflict:'+m.id);
    existing++;
   }else{
    await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,ingest_state) VALUES(${m.id},${m.started_at},${m.duration_seconds},${m.radiant_win},true,'accepted')`.execute(tx);
    for(const p of m.players)await sql`INSERT INTO match_players(match_id,player_slot,source_account_id,hero_id) VALUES(${m.id},${p.player_slot},${p.source_account_id},${p.hero_id})`.execute(tx);
    imported++;
   }
   await sql`INSERT INTO descriptive_valve_receipts(match_id,batch_sha256,provider,status,fetched_at,payload_sha256,source_url,raw_body)
    VALUES(${m.id},${sha256},'valve','accepted',${m.fetchedAt},${m.payloadSha256},${m.url},${m.rawBody}) ON CONFLICT DO NOTHING`.execute(tx);
   const r=(await sql`SELECT fetched_at,payload_sha256,source_url,raw_body FROM descriptive_valve_receipts WHERE match_id=${m.id}`.execute(tx)).rows[0];
   assert(r.fetched_at.toISOString()===m.fetchedAt&&r.payload_sha256===m.payloadSha256&&r.source_url===m.url&&r.raw_body===m.rawBody,'receipt_conflict:'+m.id);
  }
  return {format:'descriptive-valve-import-v1',checkedAt:now,sha256,leagueId:batch.leagueId,sourceMaps:batch.maps.length,
   summaryMaps:batch.summaryMaps,imported,existing,providerRequests:0,workingHistoryChanged:false,researchChanged:false,
   ...(batch.eligibility?{valveReview:batch.eligibility.reviewSha256,providerTier:batch.eligibility.providerTier}:{})};
 });
}
