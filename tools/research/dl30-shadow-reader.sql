-- psql as cluster administrator. The matching Linux service user connects by local peer authentication.
\set ON_ERROR_STOP on
SELECT 'CREATE ROLE "dota-bo3-reader" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-bo3-reader') \gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-bo3-reader' AND rolcanlogin AND rolpassword IS NULL
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-bo3-reader'::regrole)
    THEN RAISE EXCEPTION 'unexpected shadow role'; END IF;
END $$;
ALTER ROLE "dota-bo3-reader" SET default_transaction_read_only=on;
GRANT CONNECT ON DATABASE dota_registry,dota_operations_stage TO "dota-bo3-reader";
\connect dota_registry
GRANT USAGE ON SCHEMA public TO "dota-bo3-reader";
GRANT SELECT(sha256,stored_at,body) ON public.research_artifacts TO "dota-bo3-reader";
\connect dota_operations_stage
GRANT USAGE ON SCHEMA public,operations_sync TO "dota-bo3-reader";
GRANT SELECT(revision) ON operations_sync.receipts TO "dota-bo3-reader";
GRANT SELECT ON public.upcoming_source_observations,public.bo3_readiness_observations,
  public.expected_roster_catalogue_bindings,public.provider_team_catalogue,public.provider_player_links,
  public.players TO "dota-bo3-reader";
GRANT SELECT(id,is_active,account_role) ON public.app_users TO "dota-bo3-reader";
