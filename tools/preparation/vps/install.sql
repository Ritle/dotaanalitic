\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
SELECT current_database() AS target \gset
GRANT CONNECT ON DATABASE :"target" TO "dota-preparation";
SET LOCAL ROLE dota_operations_loader;
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '108_shared_general_lineups.sql'
   OR (SELECT checksum FROM public.schema_migrations WHERE filename='108_shared_general_lineups.sql')
     IS DISTINCT FROM '1c7e27b9b7e2cfda1b5f3f58ddd73ca93d842fd0688768fa119e4a08c2225cd3'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
END $$;
\ir 109_preparation_worker.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('109_preparation_worker.sql',:'checksum');
GRANT USAGE ON SCHEMA public,preparation_authority,bo3_watch,schedule_feed TO "dota-preparation";
GRANT SELECT ON schedule_feed.pages,bo3_watch.rosters,public.provider_team_catalogue,public.provider_player_links,
 public.expected_roster_catalogue_bindings,public.owner_lineup_templates,public.player_account_evidence,
 public.player_external_accounts,preparation_authority.current_general_lineups TO "dota-preparation";
GRANT SELECT(id,is_active,account_role) ON public.app_users TO "dota-preparation";
GRANT EXECUTE ON FUNCTION preparation_authority.lock_active_owner(uuid) TO "dota-preparation";
GRANT SELECT,INSERT,UPDATE ON preparation_authority.worker_stages,preparation_authority.worker_results TO "dota-preparation";
GRANT SELECT,INSERT,UPDATE,DELETE ON preparation_authority.history_demand TO "dota-preparation";
GRANT SELECT,INSERT ON preparation_authority.worker_rosters,preparation_authority.requests,
 preparation_authority.validation_receipts,preparation_authority.decisions TO "dota-preparation";
GRANT SELECT,INSERT,UPDATE(revision) ON preparation_authority.heads TO "dota-preparation";
GRANT SELECT ON preparation_authority.worker_stages,preparation_authority.worker_results TO dota_registry_pc1,dota_registry_pc2;
DO $$ BEGIN
 IF has_table_privilege('dota-preparation','preparation_authority.general_lineups','INSERT,UPDATE,DELETE')
 OR has_function_privilege('dota-preparation','preparation_authority.save_general_lineup(bigint,integer,uuid,text,jsonb)','EXECUTE')
 OR has_column_privilege('dota-preparation','public.app_users','password_hash','SELECT')
 OR has_table_privilege('dota-preparation','public.upcoming_source_observations','INSERT,UPDATE,DELETE')
 THEN RAISE EXCEPTION 'unsafe_preparation_grants'; END IF;
END $$;
COMMIT;
