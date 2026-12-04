\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dota_operations_stage' OR current_user<>'postgres' THEN RAISE EXCEPTION 'wrong target'; END IF;
END $$;
SELECT 'CREATE ROLE "dota-bo3-prepare" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-bo3-prepare') \gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-bo3-prepare' AND rolcanlogin AND rolpassword IS NULL
    AND rolinherit AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-bo3-prepare'::regrole AND roleid<>'dota-bo3-reader'::regrole)
    THEN RAISE EXCEPTION 'unexpected preparation role'; END IF;
END $$;
GRANT "dota-bo3-reader" TO "dota-bo3-prepare";
SET LOCAL ROLE dota_operations_loader;
\ir feed-bo3-table.sql
\ir feed-bo3-scores.sql
GRANT USAGE ON SCHEMA schedule_feed TO "dota-bo3-prepare";
GRANT SELECT ON schedule_feed.pages TO "dota-bo3-prepare";
GRANT SELECT,INSERT ON schedule_feed.bo3_inputs TO "dota-bo3-prepare";
GRANT SELECT ON schedule_feed.bo3_inputs TO dota_registry_pc1,dota_registry_pc2,dota_operations_sync;
GRANT SELECT ON schedule_feed.pair_observations TO "dota-bo3-prepare";
GRANT SELECT,INSERT ON schedule_feed.bo3_research_scores TO "dota-bo3-prepare";
GRANT SELECT,INSERT(score_id) ON schedule_feed.bo3_score_witnesses TO "dota-bo3-prepare";
GRANT SELECT ON schedule_feed.bo3_research_scores,schedule_feed.bo3_score_witnesses TO dota_registry_pc1,dota_registry_pc2,dota_operations_sync;
COMMIT;
