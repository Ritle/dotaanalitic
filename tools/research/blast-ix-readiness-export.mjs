import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import pg from 'pg';
const [output, ...extras] = process.argv.slice(2);
assert(output && !extras.length, 'Expected one new local output path');
const db = new pg.Client({connectionString: process.env.DATABASE_URL});
await db.connect();
try {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await db.query("SET LOCAL statement_timeout = '20s'");
  await db.query("SET LOCAL TIME ZONE 'UTC'");
  const rows = {};
  const queries = {
    schedules: `SELECT k,id::text,recorded_at,source_fetched_at,row FROM (
      SELECT 'schedule' k,id,recorded_at,source_fetched_at,snapshot_text FROM upcoming_source_observations WHERE cache_key='schedule'
      UNION ALL SELECT 'page:'||page,id,recorded_at,source_fetched_at,snapshot_text FROM upcoming_page_observations
      ) s CROSS JOIN LATERAL jsonb_array_elements(s.snapshot_text::jsonb->'data') AS row
      WHERE row#>>'{eventSeries,providerEventSeriesId}'='11187' ORDER BY recorded_at,k,id,row->>'providerMatchId'`,
    rosters: `SELECT cache_key,id::text,recorded_at,source_fetched_at,row FROM upcoming_source_observations
      CROSS JOIN LATERAL jsonb_array_elements(snapshot_text::jsonb->'data') AS row
      WHERE cache_key LIKE 'tournament:%' AND recorded_at >= '2026-11-18' AND recorded_at < '2026-12-01'
      ORDER BY recorded_at,id,row->>'providerTeamId'`,
    catalogue: `SELECT b.id::text, b.team_id::text, provider_team_id::text, recorded_at,
      binding->'usable' AS usable, (SELECT jsonb_agg(p - 'linkToken') FROM jsonb_array_elements(binding->'players') p) AS players
      FROM expected_roster_catalogue_bindings b
      WHERE recorded_at < '2026-12-01' ORDER BY recorded_at,b.id`,
    autoRoles: `SELECT id::text,binding_id::text,recorded_at,expires_at,account_ids::text[] FROM automatic_lineup_roles ORDER BY id`,
    manualRoles: `SELECT id::text,team_id::text,confirmed_at,lineup FROM owner_lineup_templates
      WHERE confirmed_at<'2026-12-01' ORDER BY confirmed_at,id`,
    history: `SELECT p.opendota_account_id::text AS account,m.id::text AS map,
      greatest(m.started_at+make_interval(secs=>m.duration_seconds),m.created_at,m.updated_at,m.synced_at) AS available_at
      FROM match_players mp JOIN players p ON p.id=mp.player_id JOIN matches m ON m.id=mp.match_id
      WHERE m.is_pro IS TRUE AND m.radiant_win IS NOT NULL AND m.duration_seconds>0 AND m.detail_status='complete'
      AND greatest(m.started_at+make_interval(secs=>m.duration_seconds),m.created_at,m.updated_at,m.synced_at)<'2026-12-01'
      AND EXISTS (SELECT FROM expected_roster_catalogue_bindings b CROSS JOIN LATERAL jsonb_array_elements(b.binding->'players') member
        WHERE member->>'accountId'=p.opendota_account_id::text)
      ORDER BY available_at,m.id,p.id`,
    teams: 'SELECT opendota_team_id::text,name,tag FROM teams WHERE opendota_team_id IS NOT NULL ORDER BY opendota_team_id',
    prepare: 'SELECT provider_match_id::text,created_at FROM upcoming_forecast_preparations ORDER BY created_at',
    attempts: `SELECT provider_match_id::text, snapshot_text::jsonb->>'checkedAt' AS checked_at
      FROM series_journal_revisions WHERE snapshot_text::jsonb->>'editionId'='11187' ORDER BY id`,
    results: `SELECT provider_match_id::text, result->>'state' state FROM bo3_result_decisions WHERE EXISTS
      (SELECT FROM series_journal_revisions j WHERE j.provider_match_id=bo3_result_decisions.provider_match_id
      AND j.snapshot_text::jsonb->>'editionId'='11187') ORDER BY checked_at`,
  };
  for (const [label, sql] of Object.entries(queries)) rows[label] = (await db.query(sql)).rows;
  await writeFile(output, JSON.stringify(rows), {flag:'wx'});
  console.log(Object.fromEntries(Object.entries(rows).map(([label,data])=>[label,data.length])));
} finally { await db.end(); }
