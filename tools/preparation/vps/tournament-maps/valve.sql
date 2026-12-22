\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(20635,749);
SELECT pg_advisory_xact_lock(20635,750);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='tournament_maps'
  AND table_name='selection' AND column_name='allowed_ids')
 OR NOT EXISTS (SELECT FROM public.schema_migrations WHERE filename='114_preparation_request_cache.sql'
    AND checksum='16eca4bb9e7ccaaa7849c2d6630f367dedbf40055bfbb37e98b6c4dc2fc70047')
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
-- Separate private receipts and per-stage projections. Never update OpenDota rows.
CREATE TABLE IF NOT EXISTS tournament_maps.valve_state (
 league_id bigint PRIMARY KEY CHECK(league_id>0), season_id text NOT NULL,
 retry_at timestamptz NOT NULL, grid jsonb, proofs jsonb NOT NULL CHECK(jsonb_typeof(proofs)='object'));
CREATE TABLE IF NOT EXISTS tournament_maps.valve_lists (
 stage bigint PRIMARY KEY CHECK(stage>0), league_id bigint NOT NULL CHECK(league_id>0),
 season_id text NOT NULL, league text NOT NULL, edition text NOT NULL,
 checked timestamptz NOT NULL, grid_at timestamptz NOT NULL CHECK(grid_at<=checked),
 body text NOT NULL CHECK(octet_length(body)<2000000),digest text NOT NULL CHECK(digest=encode(sha256(convert_to(body,'UTF8')),'hex')),
 CHECK(body::jsonb->>'tournamentId'=stage::text AND body::jsonb->>'leagueId'=league_id::text
   AND (body::jsonb#>>'{grid,fetchedAt}')::timestamptz=grid_at AND jsonb_array_length(body::jsonb->'maps')>0));
ALTER VIEW tournament_maps.available RENAME TO opendota_available;
CREATE VIEW tournament_maps.available WITH (security_barrier=true) AS
 WITH primary_maps AS MATERIALIZED (
  SELECT * FROM tournament_maps.opendota_available WHERE jsonb_array_length(body::jsonb->'maps')>0
 )
 SELECT * FROM primary_maps
 UNION ALL
 SELECT a.stage,v.league_id::text,v.checked,v.body,v.digest
 FROM (SELECT *,count(*) OVER (PARTITION BY stage) n FROM tournament_maps.active) a
 JOIN tournament_maps.valve_lists v ON a.stage=v.stage::text AND a.league=v.league AND a.edition=v.edition
   AND v.season_id=a.league_key||'/'||a.edition_id
 WHERE a.n=1 AND v.grid_at>=statement_timestamp()-interval '6 hours' AND v.checked<=statement_timestamp()
 AND NOT EXISTS (SELECT FROM primary_maps p WHERE p.stage=a.stage);
REVOKE ALL ON tournament_maps.valve_state,tournament_maps.valve_lists,tournament_maps.available FROM PUBLIC;
REVOKE SELECT ON tournament_maps.opendota_available FROM dota_operations_sync;
GRANT SELECT ON tournament_maps.opendota_available TO "dota-history-fill";
GRANT SELECT,INSERT,UPDATE,DELETE ON tournament_maps.valve_state,tournament_maps.valve_lists TO "dota-history-fill";
GRANT SELECT ON tournament_maps.available TO dota_operations_sync;
DO $$ BEGIN
 IF EXISTS (SELECT FROM information_schema.tables t WHERE table_schema='tournament_maps' AND table_name<>'available'
  AND has_table_privilege('dota_operations_sync',format('%I.%I',t.table_schema,t.table_name),'SELECT,INSERT,UPDATE,DELETE'))
 OR has_table_privilege('dota_operations_sync','tournament_maps.available','INSERT,UPDATE,DELETE')
 OR NOT has_table_privilege('dota_operations_sync','tournament_maps.available','SELECT')
 THEN RAISE EXCEPTION 'unsafe_access'; END IF;
END $$;
COMMIT;
