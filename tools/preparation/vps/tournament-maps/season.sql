\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(20635,749);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR to_regclass('tournament_maps.available') IS NULL OR NOT EXISTS (
   SELECT FROM public.schema_migrations WHERE filename='114_preparation_request_cache.sql'
   AND checksum='16eca4bb9e7ccaaa7849c2d6630f367dedbf40055bfbb37e98b6c4dc2fc70047')
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
-- NULL remains the original exact-title path. Never expose a previous edition
-- while a new event using the same numeric OpenDota league waits for its turn.
ALTER TABLE tournament_maps.selection ADD COLUMN season_id text;
ALTER TABLE tournament_maps.cache ADD COLUMN season_id text;
CREATE OR REPLACE VIEW tournament_maps.active WITH (security_barrier=true) AS
 SELECT DISTINCT s.stage::text stage,m#>>'{league,name}' league,m#>>'{eventSeries,name}' edition,
   m#>>'{league,providerLeagueId}' league_key,m#>>'{eventSeries,providerEventSeriesId}' edition_id
 FROM preparation_authority.stage_scope s
 LEFT JOIN preparation_authority.extra_pages e ON e.id=s.extra_id
 LEFT JOIN schedule_feed.pages p ON p.id=s.schedule_id
 CROSS JOIN LATERAL jsonb_array_elements(coalesce(e.body,p.snapshot_text)::jsonb->'data') m
 WHERE s.watch_until>statement_timestamp() AND s.failure IS NULL
 AND m#>>'{tournament,providerTournamentId}'=s.stage::text
 AND m#>>'{league,name}' IS NOT NULL AND m#>>'{eventSeries,name}' IS NOT NULL;
CREATE OR REPLACE VIEW tournament_maps.available WITH (security_barrier=true) AS
 SELECT s.stage::text stage,c.league_id::text league_id,c.checked,c.body,c.digest
 FROM tournament_maps.active a JOIN tournament_maps.selection s
 ON a.stage=s.stage::text AND a.league=s.league AND a.edition=s.edition
 JOIN tournament_maps.cache c USING(league_id)
 WHERE c.checked BETWEEN statement_timestamp()-interval '6 hours' AND statement_timestamp()
 AND c.season_id IS NOT DISTINCT FROM s.season_id
 AND (s.season_id IS NULL OR s.season_id=a.league_key||'/'||a.edition_id);

-- Only the public pairing, time and event identifiers are needed. Both
-- sources publish snapshots of upcoming matches; no final results are read.
CREATE VIEW tournament_maps.fixtures WITH (security_barrier=true) AS
 WITH pages AS (
  SELECT fetched_at,snapshot_text AS body FROM schedule_feed.pages
   WHERE fetched_at BETWEEN statement_timestamp()-interval '31 days' AND statement_timestamp()
  UNION ALL
  SELECT fetched_at,body FROM preparation_authority.extra_pages
   WHERE fetched_at BETWEEN statement_timestamp()-interval '31 days' AND statement_timestamp()
 ), latest AS (
  -- The feed may repeat a fixture past its scheduled start. Require evidence
  -- of the latest pairing before kickoff, without reviving superseded rows.
  SELECT DISTINCT ON (m->>'providerMatchId') m,
   min(fetched_at) FILTER (WHERE fetched_at<(m->>'scheduledAt')::timestamptz)
    OVER (PARTITION BY m->>'providerMatchId',
    m#>>'{league,providerLeagueId}',m#>>'{eventSeries,providerEventSeriesId}',
    m#>>'{tournament,providerTournamentId}',m->>'seriesBestOf',m->>'status',
    m#>>'{opponents,0,providerTeamId}',m#>>'{opponents,1,providerTeamId}',
    m#>>'{opponents,0,name}',m#>>'{opponents,1,name}') AS seen_at
  FROM pages CROSS JOIN LATERAL jsonb_array_elements(body::jsonb->'data') m
  WHERE m->>'providerMatchId' IS NOT NULL
  ORDER BY m->>'providerMatchId',fetched_at DESC,m::text
 )
 SELECT m->>'providerMatchId' fixture,m#>>'{league,providerLeagueId}' league_key,
   m#>>'{eventSeries,providerEventSeriesId}' edition_id,m#>>'{league,name}' league,
   m#>>'{eventSeries,name}' edition,m->>'scheduledAt' scheduled,m->>'seriesBestOf' format,
   m#>>'{opponents,0,name}' first_name,m#>>'{opponents,1,name}' second_name,
   m#>>'{opponents,0,providerTeamId}' first_id,m#>>'{opponents,1,providerTeamId}' second_id,seen_at AS fetched_at
 FROM latest
 WHERE m->>'status'='not_started' AND seen_at<(m->>'scheduledAt')::timestamptz
   AND (m->>'scheduledAt')::timestamptz BETWEEN statement_timestamp()-interval '31 days' AND statement_timestamp()
   AND jsonb_array_length(m->'opponents')=2;
REVOKE ALL ON tournament_maps.fixtures FROM PUBLIC;
GRANT SELECT ON tournament_maps.fixtures TO "dota-history-fill";
DO $$ BEGIN
 IF has_table_privilege('dota_operations_sync','tournament_maps.fixtures','SELECT')
 OR has_table_privilege('dota_operations_sync','tournament_maps.cache','SELECT,INSERT,UPDATE,DELETE')
 OR NOT has_table_privilege('dota_operations_sync','tournament_maps.available','SELECT')
 THEN RAISE EXCEPTION 'unsafe_access'; END IF;
END $$;
COMMIT;
