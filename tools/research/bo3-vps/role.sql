\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dota_operations_stage' OR current_user<>'postgres'
    THEN RAISE EXCEPTION 'wrong database'; END IF;
END $$;
SELECT 'CREATE ROLE "dota-bo3-watch" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-bo3-watch') \gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-bo3-watch' AND rolcanlogin AND rolpassword IS NULL
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-bo3-watch'::regrole)
    THEN RAISE EXCEPTION 'unexpected monitor role'; END IF;
END $$;
GRANT CONNECT ON DATABASE dota_operations_stage TO "dota-bo3-watch";
GRANT USAGE ON SCHEMA public TO "dota-bo3-watch";
SET LOCAL ROLE dota_operations_loader;
\ir schema.sql
GRANT USAGE ON SCHEMA schedule_feed,bo3_watch TO "dota-bo3-watch";
GRANT SELECT ON schedule_feed.pages, public.player_account_evidence, public.player_external_accounts,
  public.expected_roster_catalogue_bindings, public.provider_player_links TO "dota-bo3-watch";
GRANT SELECT(id,account_role,is_active) ON public.app_users TO "dota-bo3-watch";
GRANT SELECT(id,opendota_account_id,created_at) ON public.players TO "dota-bo3-watch";
GRANT SELECT,INSERT ON bo3_watch.forecasts,bo3_watch.deadlines TO "dota-bo3-watch";
GRANT SELECT,INSERT(page_id,release_sha,slots) ON bo3_watch.cycles TO "dota-bo3-watch";
GRANT SELECT,INSERT(code,meetings) ON bo3_watch.alerts TO "dota-bo3-watch";
GRANT SELECT ON bo3_watch.rosters TO "dota-bo3-watch";
GRANT USAGE ON SCHEMA bo3_watch TO "dota-schedule";
GRANT SELECT ON bo3_watch.roster_requests TO "dota-schedule";
GRANT SELECT,INSERT(stage,fetched_at,body,digest,failure) ON bo3_watch.rosters TO "dota-schedule";
GRANT USAGE ON SCHEMA bo3_watch TO dota_registry_pc1,dota_registry_pc2;
GRANT SELECT ON bo3_watch.cycles,bo3_watch.alerts TO dota_registry_pc1,dota_registry_pc2;
COMMIT;
