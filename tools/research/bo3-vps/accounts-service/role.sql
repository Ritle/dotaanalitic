\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dota_operations_stage' OR current_user<>'postgres'
    THEN RAISE EXCEPTION 'wrong database'; END IF;
END $$;
SELECT 'CREATE ROLE "dota-bo3-accounts" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-bo3-accounts') \gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-bo3-accounts' AND rolcanlogin AND rolpassword IS NULL
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-bo3-accounts'::regrole)
    THEN RAISE EXCEPTION 'unexpected accounts role'; END IF;
END $$;
GRANT CONNECT ON DATABASE dota_operations_stage TO "dota-bo3-accounts";
SET LOCAL ROLE dota_operations_loader;
\ir reports.sql
GRANT USAGE ON SCHEMA schedule_feed,bo3_watch TO "dota-bo3-accounts";
GRANT SELECT ON schedule_feed.pages,bo3_watch.cycles,bo3_watch.account_reports TO "dota-bo3-accounts";
GRANT INSERT(page_id,data_page,input_sha,release_sha,body,digest) ON bo3_watch.account_reports TO "dota-bo3-accounts";
GRANT SELECT ON bo3_watch.account_reports TO dota_registry_pc1,dota_registry_pc2;
COMMIT;
