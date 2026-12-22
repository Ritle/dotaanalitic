\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(20635,750);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR to_regclass('tournament_maps.valve_state') IS NULL OR to_regclass('tournament_maps.opendota_available') IS NULL
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
DROP VIEW IF EXISTS tournament_maps.recent_leagues;
COMMIT;
