\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_database'; END IF;
 IF (SELECT relkind FROM pg_class WHERE oid='tournament_maps.available'::regclass) IS DISTINCT FROM 'v'
 THEN RAISE EXCEPTION 'expected_available_view'; END IF;
END $$;
GRANT USAGE ON SCHEMA tournament_maps TO "dota-preparation";
GRANT SELECT ON tournament_maps.available TO "dota-preparation";
GRANT SELECT(owner_user_id,panda_team_id,opendota_team_id,revoked_at)
 ON public.tournament_history_organizations TO "dota-preparation";
GRANT SELECT(owner_user_id,panda_team_id,tournament_id,opendota_team_id,league_id,revoked_at)
 ON public.stage_history_organizations TO "dota-preparation";
COMMIT;
