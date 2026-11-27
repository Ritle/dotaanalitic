import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import pg from 'pg';
import {captureWindows,loadTargets} from './bo3-fresh-history-scope.mjs';

const [output]=process.argv.slice(2);assert(output);
const windows=captureWindows(await loadTargets());
const db=new pg.Client({connectionString:process.env.DATABASE_URL});
await db.connect();
try {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const {rows:[clocks]}=await db.query(`SELECT now() AS captured_at,min(fetched_at) AS first_receipt_at
    FROM provider_ingest_receipts WHERE provider='opendota'`);
  const {rows}=await db.query(`WITH windows AS (
    SELECT * FROM unnest($1::bigint[],$2::bigint[]) w(lo,hi)
  ), candidates AS MATERIALIZED (
    SELECT m.*,l.opendota_league_id league,rt.opendota_team_id radiant,dt.opendota_team_id dire
    FROM matches m JOIN leagues l ON l.id=m.league_id JOIN teams rt ON rt.id=m.radiant_team_id JOIN teams dt ON dt.id=m.dire_team_id
    WHERE m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
      AND NOT(l.opendota_league_id=ANY($3::bigint[])) AND EXISTS (SELECT 1 FROM windows w
        WHERE m.started_at+make_interval(secs=>m.duration_seconds)>=to_timestamp(w.lo)
          AND m.started_at+make_interval(secs=>m.duration_seconds)<to_timestamp(w.hi))
  )
  SELECT m.id::text,m.league::text,extract(epoch FROM m.started_at)::float8 start_time,
    m.duration_seconds duration,m.radiant::text,m.dire::text,evidence.tier,x.players,
    r.id::text receipt_id,r.payload_sha256,r.fetched_at AS fetched_at,
    evidence.confirmed_at
  FROM candidates m JOIN provider_ingest_receipts r ON r.canonical_match_id=m.id
    AND r.provider='opendota' AND r.provider_match_id=m.id::text AND r.status IN ('accepted','partial')
    AND r.source_payload->>'match_id'=m.id::text AND r.source_payload->>'leagueid'=m.league::text
    AND r.source_payload->>'radiant_team_id'=m.radiant::text AND r.source_payload->>'dire_team_id'=m.dire::text
    AND r.source_payload->>'lobby_type'='1' AND r.source_payload->>'radiant_win'=m.radiant_win::text
    AND (r.source_payload->>'start_time')::numeric=extract(epoch FROM m.started_at)
    AND r.source_payload->>'duration'=m.duration_seconds::text
    AND r.fetched_at>=m.started_at+make_interval(secs=>m.duration_seconds) AND r.fetched_at<=now()
  JOIN LATERAL (
    SELECT o.value->>'league_tier' tier,CASE WHEN o.recorded_at IS NOT NULL THEN
      greatest(o.recorded_at,o.fetched_at,ref.fetched_at,r.fetched_at,o.known_at,r.known_at) END confirmed_at
    FROM match_field_observations o JOIN provider_reference_snapshots ref ON ref.id::text=o.value->>'reference_id'
    WHERE o.match_id=m.id AND o.receipt_id=r.id AND o.field_name='pro_classification'
      AND o.value->'value'='true'::jsonb AND o.value->>'league_tier' IN ('professional','premium')
      AND ref.provider='opendota' AND EXISTS(SELECT 1 FROM jsonb_array_elements(ref.source_payload) l
        WHERE l->>'leagueid'=m.league::text AND l->>'tier'=o.value->>'league_tier')
    ORDER BY confirmed_at ASC NULLS LAST LIMIT 1
  ) evidence ON true
  JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_array((p->>'player_slot')::int,p->>'account_id') ORDER BY (p->>'player_slot')::int) players
    FROM jsonb_array_elements(r.source_payload->'players') p
    HAVING bool_or(p->>'account_id'=ANY($4::text[]))
  ) x ON true ORDER BY m.id,r.id`,[windows.map(w=>w.from),windows.map(w=>w.until),
    windows.map(w=>w.edition),[...new Set(windows.flatMap(w=>w.accounts))]]);
  await db.query('COMMIT');
  const receipt={format:'bo3-fresh-local-receipts-v1',windows,clocks,rows};
  await writeFile(output,JSON.stringify(receipt)+'\n',{flag:'wx'});
  console.log({rows:rows.length,distinctMaps:new Set(rows.map(m=>m.id)).size,clocks});
} finally {await db.end();}
