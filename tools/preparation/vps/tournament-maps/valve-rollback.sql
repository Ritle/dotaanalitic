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
-- Restore the exact previous view, including its original filters. Retain private
-- receipts for diagnostics; never remove tournament maps or operator decisions.
DROP VIEW tournament_maps.available;
ALTER VIEW tournament_maps.opendota_available RENAME TO available;
REVOKE SELECT ON tournament_maps.available FROM "dota-history-fill";
GRANT SELECT ON tournament_maps.available TO dota_operations_sync;
REVOKE ALL ON tournament_maps.valve_state,tournament_maps.valve_lists FROM "dota-history-fill";
COMMIT;
