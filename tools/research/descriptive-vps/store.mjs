import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {isDeepStrictEqual} from 'node:util';
import {sql} from '../../../packages/db/dist/index.js';
import {parseSource} from '../../../packages/ingestion/dist/index.js';
const {z}=createRequire(new URL('../../../apps/worker/package.json',import.meta.url))('zod');
const id=z.string().regex(/^[1-9]\d*$/),sha=z.string().regex(/^[0-9a-f]{64}$/),time=z.iso.datetime();
const object=fields=>z.object(fields).strict(),integer=z.number().int().positive();
export const schemas={
 matches:object({id,started_at:time,duration_seconds:integer,radiant_win:z.boolean(),is_pro:z.literal(true),ingest_state:z.literal('accepted'),patch_id:z.null()}),
 match_players:object({match_id:id,player_slot:z.number().int(),source_account_id:id,hero_id:integer}),
 provider_ingest_receipts:object({provider:z.literal('opendota'),provider_match_id:id,canonical_match_id:id,status:z.literal('accepted'),fetched_at:time,payload_sha256:sha,source_payload:z.record(z.string(),z.unknown())}),
 reviewed_server_patch:object({server_version:integer,patch_label:z.string().min(1),evidence_ref:z.string().regex(/^SteamTracking\/GameTracking-Dota2@[a-f0-9]{40}$/)}),
 replay_patch_lookup:object({match_id:id,cluster:integer.max(9999),salt:id,attempts:z.number().int().nonnegative(),next_check_at:time,provider_blocked_until:time.nullable(),
 status:z.enum(['pending','retry','unavailable','header_read']),server_version:integer.nullable(),header_sha256:sha.nullable(),fetched_at:time.nullable()}),
 reviewed_map_patch:object({match_id:id,patch_label:z.string().min(1),server_version:integer,header_sha256:sha,reviewed_at:time,evidence_ref:z.string().min(1)}),
 server_patch_archive_checks:object({server_version:integer,attempts:integer,status:z.enum(['checking','unresolved','failed','rate_limited','confirmed','conflict']),
 next_check_at:time,checked_at:time.nullable(),revision:z.string().regex(/^[a-f0-9]{40}$/).nullable(),steam_build_id:id.nullable(),patch_label:z.string().nullable(),steam_inf_sha256:sha.nullable(),patch_notes_sha256:sha.nullable()}),
};
const Schema=object({format:z.literal('descriptive-archive-v1'),exportedAt:time,leagueId:id,replayRunSha256:sha,
 headerReads:z.array(object({source:z.string().regex(/^http:\/\/replay[1-9]\d{0,3}\.valve\.net\/570\/[1-9]\d*_[1-9]\d*\.dem\.bz2$/),version:integer,sha,recordedAt:time})).max(500),
 tables:object(Object.fromEntries(Object.entries(schemas).map(([name,schema])=>[name,z.array(schema).max(5000)])))});
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const keys={matches:['id'],match_players:['match_id','player_slot'],provider_ingest_receipts:['canonical_match_id'],reviewed_server_patch:['server_version'],replay_patch_lookup:['match_id'],reviewed_map_patch:['match_id'],server_patch_archive_checks:['server_version']};
export function validateSnapshot(input){
 const value=Schema.parse(input),t=value.tables;
 assert(t.matches.length>0&&t.matches.length<=500,'invalid_map_count');
 assert.equal(value.headerReads.length,t.replay_patch_lookup.length,'header_scope_mismatch');
 assert.equal(new Set(value.headerReads.map(r=>r.source)).size,value.headerReads.length,'duplicate_header');
 for(const [name,rows] of Object.entries(t))assert.equal(new Set(rows.map(r=>keys[name].map(k=>r[k]).join(':'))).size,rows.length,'duplicate_'+name);
 const ids=new Set(t.matches.map(m=>m.id));
 for(const name of ['match_players','replay_patch_lookup','reviewed_map_patch'])assert(t[name].every(r=>ids.has(r.match_id)),'foreign_map');
 assert.equal(t.provider_ingest_receipts.length,ids.size);
 assert(t.provider_ingest_receipts.every(r=>ids.has(r.canonical_match_id)),'foreign_receipt');
 for(const m of t.matches){
  const players=t.match_players.filter(p=>p.match_id===m.id).sort((a,b)=>a.player_slot-b.player_slot);
  assert.deepEqual(players.map(p=>p.player_slot),[0,1,2,3,4,128,129,130,131,132]);
  assert.equal(new Set(players.map(p=>p.source_account_id)).size,10);assert.equal(new Set(players.map(p=>p.hero_id)).size,10);
  assert(players.every(p=>BigInt(p.source_account_id)<=4294967295n),'invalid_account');
  const r=t.provider_ingest_receipts.find(r=>r.canonical_match_id===m.id);
  assert.equal(r.provider_match_id,m.id);
  const bytes=JSON.stringify(r.source_payload);
  const {match,projection}=parseSource({rawBody:bytes,source:{provider:'opendota',endpoint:'/matches/'+m.id,
   adapterVersion:'opendota-projection-replay-v1',payloadSha256:digest(bytes),fetchedAt:r.fetched_at,knownAt:null}},m.id);
  assert(match&&isDeepStrictEqual(projection,r.source_payload),'invalid_projection');
  assert.deepEqual([match.start_time*1000,match.duration,match.radiant_win,match.leagueid],[Date.parse(m.started_at),m.duration_seconds,m.radiant_win,value.leagueId],'canonical_mismatch');
  assert.deepEqual(match.players.map(p=>[p.player_slot,p.account_id,p.hero_id]).sort((a,b)=>a[0]-b[0]),players.map(p=>[p.player_slot,p.source_account_id,p.hero_id]),'slot_mismatch');
  assert(Date.parse(m.started_at)+m.duration_seconds*1000<Date.parse(r.fetched_at),'unfinished_receipt');
 }
 for(const h of t.replay_patch_lookup){
  assert(BigInt(h.salt)<=4294967295n,'invalid_salt');
  assert.equal(h.status==='header_read',h.server_version!==null&&h.header_sha256!==null&&h.fetched_at!==null,'invalid_header_state');
  // The normalized map projection omits replay URLs. Bind the importer-validated
  // queue locator to the separately captured successful header read instead.
  const reads=value.headerReads.filter(r=>r.source==='http://replay'+h.cluster+'.valve.net/570/'+h.match_id+'_'+h.salt+'.dem.bz2');
  assert.equal(reads.length,1,'replay_locator_mismatch');
  assert.equal(reads[0].version,h.server_version);assert.equal(reads[0].sha,h.header_sha256);
  assert(reads[0].recordedAt<=h.fetched_at,'header_clock_conflict');
 }
 for(const r of t.reviewed_map_patch){
  const h=t.replay_patch_lookup.find(h=>h.match_id===r.match_id),b=t.reviewed_server_patch.find(b=>b.server_version===r.server_version);
  assert(h&&b&&h.status==='header_read'&&h.server_version===r.server_version&&h.header_sha256===r.header_sha256&&b.patch_label===r.patch_label,'patch_conflict');
  assert.equal(r.evidence_ref,'replay_patch_lookup/'+r.match_id+' '+b.evidence_ref);
  assert(h.fetched_at<=r.reviewed_at&&r.reviewed_at<=value.exportedAt,'patch_clock_conflict');
 }
 for(const b of t.reviewed_server_patch)assert(t.replay_patch_lookup.some(h=>h.server_version===b.server_version),'foreign_build');
 for(const c of t.server_patch_archive_checks){
  const b=t.reviewed_server_patch.find(b=>b.server_version===c.server_version);assert(b,'foreign_build_check');
  if(c.status==='confirmed')assert(b.patch_label===c.patch_label&&b.evidence_ref==='SteamTracking/GameTracking-Dota2@'+c.revision
   &&c.steam_inf_sha256&&c.patch_notes_sha256&&c.steam_build_id,'build_proof_conflict');
 }
 return value;
}
export async function assertDestination(db){
 const row=(await sql`SELECT current_database() name,to_regclass('public.app_users') app`.execute(db)).rows[0];
 assert(row.name==='dota_descriptive_history'||/^codex_descriptive_[a-f0-9]+$/.test(row.name),'wrong_destination');
 assert.equal(row.app,null,'application_database_forbidden');
 assert.deepEqual((await sql`SELECT revision,purpose FROM descriptive_archive_control`.execute(db)).rows,[{revision:1,purpose:'descriptive-only'}]);
}
async function compareRow(db,name,row){
 const where=sql.join(keys[name].map(k=>sql`${sql.ref(k)}=${row[k]}`),sql` AND `);
 const columns=Object.keys(row);
 const found=(await sql`SELECT ${sql.join(columns.map(k=>sql.ref(k)))} FROM ${sql.table(name)} WHERE ${where}`.execute(db)).rows;
 assert.equal(found.length,1,'missing_'+name);
 const actual=JSON.parse(JSON.stringify(found[0]));
 assert(isDeepStrictEqual(actual,row),'conflict_'+name);
}
export async function importSnapshot(db,input){
 const snapshot=validateSnapshot(input),text=JSON.stringify(snapshot),sha256=digest(text);
 await assertDestination(db);
 return db.transaction().execute(async tx=>{
  await sql`SELECT pg_advisory_xact_lock(20635,742)`.execute(tx);
  const previous=(await sql`SELECT snapshot_text FROM descriptive_archive_batches WHERE sha256=${sha256}`.execute(tx)).rows[0];
  for(const [name,rows] of Object.entries(snapshot.tables)){
   // Foreign keys require maps and build catalogue before their child evidence.
   for(const row of rows){
    if(!previous){
     const columns=Object.keys(row);
     await sql`INSERT INTO ${sql.table(name)} (${sql.join(columns.map(k=>sql.ref(k)))})
      VALUES(${sql.join(columns.map(k=>k==='source_payload'?JSON.stringify(row[k]):row[k]))})
      ON CONFLICT DO NOTHING`.execute(tx);
    }
    // Runtime queue state may advance after a snapshot; never reset attempts/leases.
    if(name==='replay_patch_lookup')await compareRow(tx,name,{match_id:row.match_id,cluster:row.cluster,salt:row.salt});
    else if(name!=='server_patch_archive_checks')await compareRow(tx,name,row);
   }
  }
  if(previous){assert.equal(previous.snapshot_text,text);return {status:'unchanged',sha256,maps:snapshot.tables.matches.length};}
  await sql`INSERT INTO descriptive_archive_batches(sha256,map_count,snapshot_text) VALUES(${sha256},${snapshot.tables.matches.length},${text})`.execute(tx);
  return {status:'imported',sha256,maps:snapshot.tables.matches.length};
 });
}

export async function verifySnapshot(db,input){
 const snapshot=validateSnapshot(input);
 await assertDestination(db);
 return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  for(const [name,all] of Object.entries(snapshot.tables)){
   if(name==='server_patch_archive_checks'||!all.length)continue;
   const rows=name==='replay_patch_lookup'?all.map(r=>({match_id:r.match_id,cluster:r.cluster,salt:r.salt})):all;
   const columns=Object.keys(rows[0]),key=keys[name][0];
   const actual=JSON.parse(JSON.stringify((await sql`SELECT ${sql.join(columns.map(k=>sql.ref(k)))}
    FROM ${sql.table(name)} WHERE ${sql.ref(key)} IN (${sql.join([...new Set(rows.map(r=>r[key]))])})`.execute(tx)).rows));
   assert.equal(actual.length,rows.length,'count_'+name);
   const byKey=new Map(actual.map(r=>[keys[name].map(k=>r[k]).join(':'),r]));
   for(const row of rows)assert(isDeepStrictEqual(byKey.get(keys[name].map(k=>row[k]).join(':')),row),'conflict_'+name);
  }
  return {status:'verified',maps:snapshot.tables.matches.length,sha256:digest(JSON.stringify(snapshot))};
 });
}
