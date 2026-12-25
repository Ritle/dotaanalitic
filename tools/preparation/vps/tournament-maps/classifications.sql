\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='4s';
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
-- Status display only; grants neither import eligibility nor owner write access.
CREATE OR REPLACE VIEW tournament_maps.league_classifications WITH (security_barrier=true) AS
 SELECT e->>'leagueid' AS league_id,e->>'tier' AS tier,checked
 FROM tournament_maps.directory CROSS JOIN LATERAL jsonb_array_elements(entries) e
 WHERE checked<=statement_timestamp() AND checked>statement_timestamp()-interval '24 hours'
  AND e->>'leagueid' ~ '^[1-9][0-9]{0,18}$';
REVOKE ALL ON tournament_maps.league_classifications FROM PUBLIC;
GRANT SELECT ON tournament_maps.league_classifications TO dota_operations_sync;
COMMIT;
