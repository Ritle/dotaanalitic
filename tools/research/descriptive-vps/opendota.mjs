import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {sql} from '../../../packages/db/dist/index.js';
import {parseSource} from '../../../packages/ingestion/dist/index.js';
import {assertDestination,digest} from './store.mjs';
import {candidate,policy,applyMap} from './feed.mjs';
import {qualifierAdmission} from './reviewed-qualifiers.mjs';
const {z}=createRequire(new URL('../../../apps/worker/package.json',import.meta.url))('zod');
const sha=z.string().regex(/^[0-9a-f]{64}$/),time=z.iso.datetime();
const id=z.union([z.number().int().positive().safe(),z.string().regex(/^[1-9]\d{0,18}$/)])
 .transform(String).refine(v=>BigInt(v)<=9223372036854775807n);
const observation=z.object({rawBody:z.string().max(4194304),source:z.object({
 provider:z.literal('opendota'),endpoint:z.string(),fetchedAt:time,payloadSha256:sha,
 adapterVersion:z.string().min(1),knownAt:z.null(),attempts:z.number().int().positive().optional(),
 rateLimitRemaining:z.object({minute:z.number().int().nonnegative().nullable(),day:z.number().int().nonnegative().nullable(),
  month:z.number().int().nonnegative().nullable()}).strict().optional()}).strict()}).strict();
function observed(o,endpoint,now){
 assert.equal(o.source.endpoint,endpoint,'source_endpoint');assert.equal(digest(o.rawBody),o.source.payloadSha256,'source_digest');
 assert(Date.parse(o.source.fetchedAt)<=Date.parse(now),'future_source');return JSON.parse(o.rawBody);
}
// Only an exact provider URL can select the alternate origin. Never infer it from cluster alone.
export function verifiedReplay(top,id){
 const {cluster,replay_salt:salt,replay_url:url}=top;
 if(!Number.isInteger(cluster)||cluster<1||cluster>9999||!Number.isInteger(salt)||salt<1||salt>4294967295)return null;
 const path='/570/'+id+'_'+salt+'.dem.bz2';
 if(cluster===413&&url==='http://replay413.dota2.com.cn'+path)return {cluster,salt,host:'replay413.dota2.com.cn'};
 return url==='http://replay'+cluster+'.valve.net'+path?{cluster,salt}:null;
}
export function validateOpenDotaBatch(bytes,now=new Date().toISOString()){
 assert(Buffer.isBuffer(bytes)&&bytes.length<=32*1024*1024,'batch_size');time.parse(now);
 const b=z.object({format:z.literal('descriptive-opendota-batch-v1'),leagueId:id,qualifierReview:sha.optional(),
  leagues:observation,heroes:observation,maps:z.array(z.object({id,observation}).strict()).min(1).max(200),
  finalPage:z.object({status:z.literal('captured'),endpoint:z.string(),fetchedAt:time,payloadSha256:sha,rawBody:z.string().max(4194304)}).passthrough()
 }).strict().parse(JSON.parse(bytes.toString('utf8')));
 assert.equal(new Set(b.maps.map(m=>m.id)).size,b.maps.length,'duplicate_map');
 const leagues=z.array(z.object({leagueid:id,tier:z.string().nullable()})).parse(observed(b.leagues,'/leagues',now));
 assert.equal(new Set(leagues.map(l=>l.leagueid)).size,leagues.length,'duplicate_league');
 const league=leagues.find(l=>l.leagueid===b.leagueId),review=qualifierAdmission(b,league,now);
 const listed=league&&['professional','premium'].includes(league.tier);
 assert(listed||review,'league_not_pro');
 const heroIds=z.array(z.object({id:z.number().int().positive()})).parse(observed(b.heroes,'/heroes',now)).map(h=>h.id);
 const c=policy({format:'descriptive-feed-catalogue-v1',sourceArtifactSha256:digest(bytes),
  leagueSource:b.leagues.source,heroSource:b.heroes.source,leagues:listed?[{id:b.leagueId,tier:league.tier}]:[],heroIds});
 if(review)c.reviewedMapIds=b.maps.map(m=>m.id);
 const page=b.finalPage;assert.equal(page.endpoint,'/leagues/'+b.leagueId+'/matches','summary_endpoint');
 assert.equal(digest(page.rawBody),page.payloadSha256,'summary_digest');assert(Date.parse(page.fetchedAt)<=Date.parse(now),'future_summary');
 const summaries=z.array(z.object({match_id:id,leagueid:id,start_time:z.number().int().positive(),duration:z.number().int().positive(),
  radiant_win:z.boolean(),radiant_team_id:id.nullable(),dire_team_id:id.nullable()})).min(review?0:1).max(10000).parse(JSON.parse(page.rawBody));
 assert(summaries.every(m=>m.leagueid===b.leagueId),'summary_league');
 const index=new Map(summaries.map(m=>[m.match_id,m]));assert.equal(index.size,summaries.length,'duplicate_summary');
 const maps=b.maps.map(({id,observation:o})=>{
  const raw=JSON.parse(o.rawBody);assert(raw&&typeof raw==='object'&&!Array.isArray(raw)&&raw.synthetic!==true&&!('_fixture' in raw),'synthetic_or_invalid_source');
  const parsed=parseSource(o,id);assert(parsed.match,'invalid_source_map');
  const body=Buffer.from(JSON.stringify({format:'shared-player-map-v1',matchId:id,fetchedAt:o.source.fetchedAt,
   originalSha256:o.source.payloadSha256,projection:parsed.projection}));
  const p={id,fetchedAt:o.source.fetchedAt,artifact:digest(body)},data=candidate(p,{sha256:p.artifact,body},c,now);
  assert.equal(data.status,'valid','unclassified_map');
  const m=data.match,approved=review?.maps.find(m=>m.id===id);
  const s=index.get(id)??(approved?{start_time:Date.parse(approved.startedAt)/1000,duration:approved.duration,
   radiant_win:approved.radiantWin,radiant_team_id:approved.radiantTeamId,dire_team_id:approved.direTeamId}:null);
  assert(s&&m.start_time===s.start_time&&m.duration===s.duration&&m.radiant_win===s.radiant_win
   &&m.radiant_team_id===s.radiant_team_id&&m.dire_team_id===s.dire_team_id,'summary_conflict');
  assert((m.start_time+m.duration)*1000<Date.parse(page.fetchedAt),'unfinished_summary');
  return {p,data,replay:verifiedReplay(raw,id)};
 });
 // Raw responses stay in the separately shared private source artifact. No chat
 // or profile fields are copied into the descriptive SQL manifest.
 const manifest={format:'descriptive-opendota-manifest-v1',packetSha256:digest(bytes),leagueId:b.leagueId,
  leagues:b.leagues.source,heroes:b.heroes.source,summary:{endpoint:page.endpoint,fetchedAt:page.fetchedAt,payloadSha256:page.payloadSha256},
  ...(review?{qualifierAdmission:{sha256:b.qualifierReview,decision:review,providerTier:league.tier}}:{}),
  maps:maps.map(({p,data,replay})=>({id:p.id,fetchedAt:p.fetchedAt,payloadSha256:data.envelope.originalSha256,
   projectionSha256:digest(JSON.stringify(data.projection)),replay})),summaryMaps:summaries.length};
 return {maps,manifest,sha256:manifest.packetSha256};
}
export async function importOpenDotaBatch(db,bytes,{now=new Date().toISOString()}={}){
 const batch=validateOpenDotaBatch(bytes,now),manifestText=JSON.stringify(batch.manifest);
 await assertDestination(db);
 return db.transaction().execute(async tx=>{
  await sql`SELECT pg_advisory_xact_lock(20635,743)`.execute(tx);
  const allowed=(await sql`SELECT match_id FROM descriptive_feed_allowed_maps WHERE match_id=ANY(${batch.maps.map(m=>m.p.id)}::bigint[])`.execute(tx)).rows;
  assert.equal(allowed.length,batch.maps.length,'undisclosed_map');
  const previous=(await sql`SELECT manifest_text FROM descriptive_opendota_batches WHERE sha256=${batch.sha256}`.execute(tx)).rows[0];
  if(previous&&previous.manifest_text!==manifestText){
   // Before origin support the same raw packet was recorded with null China locators.
   // Accept only that exact serialization. Keep the original text frozen.
   const legacy={...batch.manifest,maps:batch.manifest.maps.map(m=>m.replay?.host?{...m,replay:null}:m)};
   assert.equal(previous.manifest_text,JSON.stringify(legacy),'manifest_conflict');
  }
  let imported=0,existing=0,queued=0;
  for(const {p,data,replay} of batch.maps){
   const status=await applyMap(tx,p,data);assert.notEqual(status,'conflict','canonical_conflict:'+p.id);
   if(status==='imported')imported++;else existing++;
   if(replay){
    const added=(await sql`INSERT INTO replay_patch_lookup(match_id,cluster,salt,next_check_at)
     VALUES(${p.id},${replay.cluster},${String(replay.salt)},${now}) ON CONFLICT DO NOTHING RETURNING match_id`.execute(tx)).rows;
    queued+=added.length;
    const locator=(await sql`SELECT cluster,salt::text FROM replay_patch_lookup WHERE match_id=${p.id}`.execute(tx)).rows[0];
    assert(locator.cluster===replay.cluster&&locator.salt===String(replay.salt),'locator_conflict:'+p.id);
    if(replay.cluster===413){
     if(added.length&&replay.host){
      await sql`INSERT INTO descriptive_replay_origins(match_id,host,salt,packet_sha256,payload_sha256)
       VALUES(${p.id},${replay.host},${locator.salt},${batch.sha256},${data.envelope.originalSha256})`.execute(tx);
     }
     const origin=(await sql`SELECT host,salt::text FROM descriptive_replay_origins WHERE match_id=${p.id}`.execute(tx)).rows[0];
     assert(origin?.host===replay.host&&(!origin||origin.salt===locator.salt),'origin_conflict:'+p.id);
    }
   }
  }
  await sql`INSERT INTO descriptive_opendota_batches(sha256,map_count,manifest_text) VALUES(${batch.sha256},${batch.maps.length},${manifestText}) ON CONFLICT DO NOTHING`.execute(tx);
  return {format:'descriptive-opendota-import-v1',checkedAt:now,sha256:batch.sha256,leagueId:batch.manifest.leagueId,
   ...(batch.manifest.qualifierAdmission?{qualifierReview:batch.manifest.qualifierAdmission.sha256}:{}),
   maps:batch.maps.length,summaryMaps:batch.manifest.summaryMaps,imported,existing,queued,providerRequests:0,workingHistoryChanged:false,researchChanged:false};
 });
}
