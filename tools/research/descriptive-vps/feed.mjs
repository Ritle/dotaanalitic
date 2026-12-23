import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {createRequire} from 'node:module';
import {sql} from '../../../packages/db/dist/index.js';
import {parseSource} from '../../../packages/ingestion/dist/index.js';
import {assertDestination,digest} from './store.mjs';
const {z}=createRequire(new URL('../../../apps/worker/package.json',import.meta.url))('zod');
const sha=z.string().regex(/^[0-9a-f]{64}$/);
const decimal=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const source=z.object({provider:z.literal('opendota'),endpoint:z.string(),fetchedAt:z.iso.datetime(),
 payloadSha256:sha}).passthrough();
export function policy(input){
 const c=z.object({format:z.literal('descriptive-feed-catalogue-v1'),sourceArtifactSha256:sha,
  leagueSource:source,heroSource:source,leagues:z.array(z.object({id:decimal,tier:z.enum(['professional','premium'])}).strict()).max(10000),
  heroIds:z.array(z.number().int().positive()).max(1000)}).strict().parse(input);
 assert.equal(c.leagueSource.endpoint,'/leagues');assert.equal(c.heroSource.endpoint,'/heroes');
 assert.equal(new Set(c.leagues.map(l=>l.id)).size,c.leagues.length,'duplicate_league');
 assert.equal(new Set(c.heroIds).size,c.heroIds.length,'duplicate_hero');
 return {...c,sha256:digest(JSON.stringify({catalogue:input,validationRevision:'descriptive-feed-validator-v2'}))};
}
export function pointer(row){
 assert(Buffer.isBuffer(row.body)&&row.body.length===123&&digest(row.body)===row.sha256,'directory_digest_mismatch');
 const p=/^player-map-v1\/([0-9]{19})\/([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z)\/([a-f0-9]{64})$/.exec(row.body.toString('utf8'));
 assert(p,'directory_format');const id=decimal.parse(BigInt(p[1]).toString());
 assert.equal(new Date(p[2]).toISOString(),p[2],'directory_clock');
 return {id,fetchedAt:p[2],artifact:p[3],sha256:row.sha256};
}
export function exposure(row){
 assert(typeof row.snapshot_text==='string'&&Buffer.byteLength(row.snapshot_text)<=16777216
  &&digest(row.snapshot_text)===row.sha256,'exposure_digest_mismatch');
 const x=JSON.parse(row.snapshot_text);
 assert.equal(x.format,'research-exposure-snapshot-v1');
 assert(['series-review','draft-lab-review'].includes(x.producer),'exposure_producer');
 assert(x.inventory&&Array.isArray(x.inventory.mapIds)&&x.inventory.mapIds.length<=100000,'exposure_shape');
 const ids=x.inventory.mapIds.map(id=>decimal.parse(id));
 assert.equal(new Set(ids).size,ids.length,'duplicate_exposure');return ids;
}
export function candidate(p,row,c,now){
 assert(row&&Buffer.isBuffer(row.body)&&row.body.length<=262144
  &&row.sha256===p.artifact&&digest(row.body)===p.artifact,'payload_digest_mismatch');
 // The VPS keeps the older ingestion package for other services. Validate the
 // shared-player-map-v1 envelope here using its stable parseSource boundary.
 const envelope=z.object({format:z.literal('shared-player-map-v1'),matchId:decimal,
  fetchedAt:z.iso.datetime({precision:3}),originalSha256:sha,
  projection:z.record(z.string(),z.unknown())}).strict().parse(JSON.parse(row.body.toString('utf8')));
 assert.equal(envelope.matchId,p.id,'map_id_mismatch');
 assert.equal(envelope.fetchedAt,p.fetchedAt,'pointer_clock_mismatch');
 const rawBody=JSON.stringify(envelope.projection);
 const observation={rawBody,source:{provider:'opendota',endpoint:'/matches/'+p.id,
  adapterVersion:'opendota-projection-replay-v1',payloadSha256:digest(rawBody),fetchedAt:p.fetchedAt,knownAt:null}};
 const {match,projection}=parseSource(observation,p.id);
 assert(match&&Date.parse(p.fetchedAt)<=Date.parse(now),'future_observation');
 assert(JSON.stringify(projection)===rawBody,'unexpected_projection_fields');
 assert(match.lobby_type===1&&match.leagueid&&match.start_time>0&&match.duration>0
  &&typeof match.radiant_win==='boolean'&&match.players?.length===10,'incomplete_map');
 assert(match.players.every(p=>p.account_id&&p.hero_id>0)
  &&new Set(match.players.map(p=>p.account_id)).size===10&&new Set(match.players.map(p=>p.hero_id)).size===10,'invalid_players');
 assert(!projection.picks_bans?.some(a=>Object.keys(a).some(k=>!['hero_id','is_pick','order','team'].includes(k))),'unexpected_draft_fields');
 assert(match.start_time*1000+match.duration*1000<Date.parse(p.fetchedAt),'unfinished_map');
 assert.deepEqual(match.players.map(p=>p.player_slot).sort((a,b)=>a-b),[0,1,2,3,4,128,129,130,131,132]);
 if(!c.leagues.some(l=>l.id===match.leagueid)&&!c.reviewedMapIds?.includes(p.id))return {status:'unclassified',reason:'league_not_in_verified_catalogue'};
 if(!match.players.every(p=>c.heroIds.includes(p.hero_id)))return {status:'unclassified',reason:'hero_not_in_verified_catalogue'};
 // Player history follows verified accounts; absent organization IDs are not
 // absent player experience. A known same organization on both sides conflicts.
 assert(!match.radiant_team_id||!match.dire_team_id||match.radiant_team_id!==match.dire_team_id,'team_identity_conflict');
 return {envelope,match,projection,status:'valid'};
}
// Reused by the original-response importer after the same candidate validation.
export async function applyMap(tx,p,data){
 const {match:m,projection,envelope}=data;
 const prior=(await sql`SELECT id,started_at,duration_seconds,radiant_win,is_pro,ingest_state FROM matches WHERE id=${p.id} FOR UPDATE`.execute(tx)).rows[0];
 if(prior){
  const slots=(await sql`SELECT player_slot,source_account_id,hero_id FROM match_players WHERE match_id=${p.id} ORDER BY player_slot`.execute(tx)).rows;
  const receipt=(await sql`SELECT source_payload FROM provider_ingest_receipts WHERE canonical_match_id=${p.id}`.execute(tx)).rows[0];
  // A prior Valve map has no OpenDota receipt yet. Compare the canonical facts
  // and require accepted Valve provenance before adding the second provider.
  const valveTable=!receipt&&(await sql`SELECT to_regclass('public.descriptive_valve_receipts') name`.execute(tx)).rows[0].name;
  const valve=valveTable&&(await sql`SELECT match_id FROM descriptive_valve_receipts WHERE match_id=${p.id}
    AND provider='valve' AND status='accepted' AND known_at IS NULL`.execute(tx)).rows.length===1;
  const same=prior.is_pro===true&&prior.ingest_state==='accepted'&&prior.started_at.getTime()===m.start_time*1000
   &&prior.duration_seconds===m.duration&&prior.radiant_win===m.radiant_win
   &&isDeepStrictEqual(slots,[...m.players].sort((a,b)=>a.player_slot-b.player_slot).map(x=>({player_slot:x.player_slot,source_account_id:x.account_id,hero_id:x.hero_id})))
   &&(receipt?isDeepStrictEqual(receipt.source_payload,projection):valve);
  if(!same){await sql`UPDATE matches SET ingest_state='conflict' WHERE id=${p.id}`.execute(tx);return 'conflict';}
  if(!receipt)await sql`INSERT INTO provider_ingest_receipts(provider,provider_match_id,canonical_match_id,status,fetched_at,payload_sha256,source_payload)
    VALUES('opendota',${p.id},${p.id},'accepted',${p.fetchedAt},${envelope.originalSha256},${JSON.stringify(projection)})`.execute(tx);
  return 'existing';
 }
 return insertNewMap(tx,p,data);
}
// The gap worker can add a validated new map but cannot modify an existing one.
export async function insertNewMap(tx,p,{match:m,projection,envelope}){
 await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,ingest_state,patch_id)
  VALUES(${p.id},${new Date(m.start_time*1000)},${m.duration},${m.radiant_win},true,'accepted',NULL)`.execute(tx);
 for(const x of m.players)await sql`INSERT INTO match_players(match_id,player_slot,source_account_id,hero_id)
  VALUES(${p.id},${x.player_slot},${x.account_id},${x.hero_id})`.execute(tx);
 await sql`INSERT INTO provider_ingest_receipts(provider,provider_match_id,canonical_match_id,status,fetched_at,payload_sha256,source_payload)
  VALUES('opendota',${p.id},${p.id},'accepted',${p.fetchedAt},${envelope.originalSha256},${JSON.stringify(projection)})`.execute(tx);
 // Normalized shared protocols have no verified replay locator: never fabricate one.
 return 'imported';
}
export async function feedCycle(db,registry,input,{limit=20,now=new Date().toISOString()}={}){
 assert(Number.isInteger(limit)&&limit>0&&limit<=100,'batch_limit');z.iso.datetime().parse(now);
 const c=policy(input);await assertDestination(db);
 return db.transaction().execute(async tx=>{
  const locked=(await sql`SELECT pg_try_advisory_xact_lock(20635,743) locked`.execute(tx)).rows[0].locked;
  if(!locked)return {status:'busy'};
  // Both source reads are read-only; at most one exclusion snapshot and limit payloads per cycle.
  return registry.transaction().setIsolationLevel('repeatable read').execute(async src=>{
   await sql`SET TRANSACTION READ ONLY`.execute(src);
   const sourceDb=(await sql`SELECT current_database() name`.execute(src)).rows[0].name;
   assert(sourceDb==='dota_registry'||/^codex_feed_[a-f0-9]+$/.test(sourceDb),'wrong_registry');
   // Start with the broadest existing inventory so bootstrap does not wait behind
   // dozens of small follow-up reports. Each snapshot still passes its own SHA.
   const meta=(await sql`SELECT sha256 FROM descriptive_feed.exposures ORDER BY octet_length(snapshot_text) DESC,recorded_at DESC,sha256 LIMIT 5001`.execute(src)).rows;
   assert(meta.length<=5000,'exposure_catalogue_limit');
   const seen=new Set((await sql`SELECT sha256 FROM descriptive_feed_exposures`.execute(tx)).rows.map(r=>r.sha256));
   const next=meta.find(r=>!seen.has(r.sha256));
   let exposureAdded=0;
   if(next){
    const row=(await sql`SELECT sha256,snapshot_text FROM descriptive_feed.exposures WHERE sha256=${next.sha256}`.execute(src)).rows[0];
    const ids=exposure(row);
    await sql`INSERT INTO descriptive_feed_exposures(sha256,map_count) VALUES(${next.sha256},${ids.length})`.execute(tx);
    await sql`INSERT INTO descriptive_feed_allowed_maps(match_id,exposure_sha256)
     SELECT value::bigint,${next.sha256} FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) v(value)
     ON CONFLICT DO NOTHING`.execute(tx);exposureAdded=ids.length;
   }
   const directory=(await sql`SELECT sha256,body FROM descriptive_feed.directory ORDER BY sha256 LIMIT 50001`.execute(src)).rows;
   assert(directory.length<=50000,'directory_limit');
   const pointers=directory.map(pointer);
   const allowed=new Set((await sql`SELECT match_id FROM descriptive_feed_allowed_maps WHERE match_id=ANY(${pointers.map(p=>p.id)}::bigint[])`.execute(tx)).rows.map(r=>r.match_id));
   const done=new Set((await sql`SELECT pointer_sha256 FROM descriptive_feed_items WHERE policy_sha256=${c.sha256}`.execute(tx)).rows.map(r=>r.pointer_sha256));
   const pending=pointers.filter(p=>allowed.has(p.id)&&!done.has(p.sha256));
   const rows=[];
   for(const p of pending.slice(0,limit)){
    const row=(await sql`SELECT sha256,body FROM descriptive_feed.payloads WHERE sha256=${p.artifact}`.execute(src)).rows[0];
    let data;
    try{data=candidate(p,row,c,now);}catch(error){
     const safe=new Set(['payload_digest_mismatch','map_id_mismatch','pointer_clock_mismatch','future_observation',
      'unexpected_projection_fields','incomplete_map','invalid_players','unexpected_draft_fields','unfinished_map','team_identity_conflict']);
     data={status:'rejected',reason:safe.has(error.message)?error.message:'protocol_validation_failed'};
    }
    const status=data.status==='valid'?await applyMap(tx,p,data):data.status;
    const reason=data.reason??(status==='conflict'?'canonical_map_disagrees':'verified_shared_protocol');
    await sql`INSERT INTO descriptive_feed_items(pointer_sha256,policy_sha256,match_id,artifact_sha256,status,reason)
     VALUES(${p.sha256},${c.sha256},${p.id},${p.artifact},${status},${reason})`.execute(tx);
    rows.push({id:p.id,status,reason});
   }
   const counts=(await sql`SELECT count(*)::int maps,count(*) FILTER(WHERE ingest_state='conflict')::int conflicts,
    count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM reviewed_map_patch p WHERE p.match_id=m.id))::int AS "unknownPatchMaps"
    FROM matches m`.execute(tx)).rows[0];
   const result={format:'descriptive-feed-cycle-v1',status:'ok',checkedAt:now,policySha256:c.sha256,
    indexedMaps:new Set(pointers.map(p=>p.id)).size,indexedRevisions:pointers.length,
    awaitingExposureRevisions:pointers.filter(p=>!allowed.has(p.id)).length,
    remainingRevisions:pending.length-rows.length,exposureAdded,
    exposureSnapshotsRemaining:meta.length-seen.size-(next?1:0),
    processed:rows.length,rows,...counts,providerRequests:0,tournamentCompleteness:'not_established'};
   await sql`INSERT INTO descriptive_feed_cycles(summary) VALUES(${JSON.stringify(result)})`.execute(tx);
   return result;
  });
 });
}
