import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {validateSnapshot,digest} from './store.mjs';
const [output,...extra]=process.argv.slice(2);
assert(output&&!extra.length,'Expected new output path');
const url=new URL(process.env.DESCRIPTIVE_HISTORY_DATABASE_URL);
assert.equal(url.pathname,'/dota_dl30_descriptive_isolated','Explicit local source only');
const db=createDatabase(url.href);
try{
 const replayRun=await readFile('.tools/descriptive-replay-patches-20261220-r2.jsonl','utf8');
 assert.equal(digest(replayRun),'bb16fefcb76c2b570158cc7754f94e6d24128a1064607c4bce27a8eba904ebf0','header_run_changed');
 const headerReads=replayRun.trim().split('\n').map(l=>JSON.parse(l)).filter(r=>r.kind==='header').map(({source,version,sha,recordedAt})=>({source,version,sha,recordedAt}));
 const snapshot=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  const ids=(await sql`SELECT m.id::text FROM matches m JOIN leagues l ON l.id=m.league_id
   WHERE l.opendota_league_id=20635 AND m.is_pro IS TRUE AND m.ingest_state='accepted' ORDER BY m.id`.execute(tx)).rows.map(m=>m.id);
  assert.equal(ids.length,52,'reviewed_scope_changed');
  const tables={};
  tables.matches=(await sql`SELECT id::text,started_at,duration_seconds,radiant_win,is_pro,ingest_state,patch_id FROM matches WHERE id=ANY(${ids}::bigint[]) ORDER BY id`.execute(tx)).rows;
  tables.match_players=(await sql`SELECT match_id::text,player_slot,source_account_id::text,hero_id FROM match_players WHERE match_id=ANY(${ids}::bigint[]) ORDER BY match_id,player_slot`.execute(tx)).rows;
  tables.provider_ingest_receipts=(await sql`SELECT DISTINCT ON(canonical_match_id) provider,provider_match_id,canonical_match_id::text,status,fetched_at,payload_sha256,source_payload
   FROM provider_ingest_receipts WHERE canonical_match_id=ANY(${ids}::bigint[]) AND provider='opendota' AND status='accepted'
   ORDER BY canonical_match_id,fetched_at DESC,id DESC`.execute(tx)).rows;
  tables.replay_patch_lookup=(await sql`SELECT * FROM replay_patch_lookup WHERE match_id=ANY(${ids}::bigint[]) ORDER BY match_id`.execute(tx)).rows;
  tables.reviewed_map_patch=(await sql`SELECT * FROM reviewed_map_patch WHERE match_id=ANY(${ids}::bigint[]) ORDER BY match_id`.execute(tx)).rows;
  assert.equal(tables.reviewed_map_patch.length,52);
  const versions=[...new Set(tables.reviewed_map_patch.map(r=>r.server_version))];
  tables.reviewed_server_patch=(await sql`SELECT * FROM reviewed_server_patch WHERE server_version=ANY(${versions}::int[]) ORDER BY server_version`.execute(tx)).rows;
  tables.server_patch_archive_checks=(await sql`SELECT * FROM server_patch_archive_checks WHERE server_version=ANY(${versions}::int[]) ORDER BY server_version`.execute(tx)).rows;
  return validateSnapshot(JSON.parse(JSON.stringify({format:'descriptive-archive-v1',exportedAt:new Date().toISOString(),leagueId:'20635',replayRunSha256:digest(replayRun),headerReads,tables})));
 });
 const text=JSON.stringify(snapshot);
 await writeFile(output,text,{flag:'wx',mode:0o600});
 console.log(JSON.stringify({maps:snapshot.tables.matches.length,players:snapshot.tables.match_players.length,bytes:Buffer.byteLength(text),sha256:digest(text)}));
}finally{await db.destroy();}
