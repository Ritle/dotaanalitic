\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(20635,749);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR to_regclass('tournament_maps.fixtures') IS NULL OR NOT EXISTS (
   SELECT FROM public.schema_migrations WHERE filename='114_preparation_request_cache.sql'
   AND checksum='16eca4bb9e7ccaaa7849c2d6630f367dedbf40055bfbb37e98b6c4dc2fc70047')
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
ALTER TABLE tournament_maps.directory ADD COLUMN pair_index jsonb;
ALTER TABLE tournament_maps.selection ADD COLUMN allowed_ids text[]
 CHECK(allowed_ids IS NULL OR (season_id IS NOT NULL AND cardinality(allowed_ids) BETWEEN 1 AND 100));
-- Suppress stale receipts immediately if a schedule correction removes a map
-- while the collector is still servicing another league.
CREATE OR REPLACE VIEW tournament_maps.available WITH (security_barrier=true) AS
 SELECT s.stage::text stage,c.league_id::text league_id,c.checked,c.body,c.digest
 FROM tournament_maps.active a JOIN tournament_maps.selection s
 ON a.stage=s.stage::text AND a.league=s.league AND a.edition=s.edition
 JOIN tournament_maps.cache c USING(league_id)
 WHERE c.checked BETWEEN statement_timestamp()-interval '6 hours' AND statement_timestamp()
 AND c.season_id IS NOT DISTINCT FROM s.season_id
 AND (s.season_id IS NULL OR s.season_id=a.league_key||'/'||a.edition_id)
 AND (s.allowed_ids IS NULL OR NOT EXISTS (
  SELECT FROM jsonb_array_elements(c.body::jsonb->'maps') m
   WHERE NOT (m->>'mapId'=ANY(s.allowed_ids))));
DO $$ BEGIN
 IF has_table_privilege('dota_operations_sync','tournament_maps.directory','SELECT')
 OR has_table_privilege('dota_operations_sync','tournament_maps.selection','SELECT')
 OR NOT has_table_privilege('dota_operations_sync','tournament_maps.available','SELECT')
 THEN RAISE EXCEPTION 'unsafe_access'; END IF;
END $$;
COMMIT;
