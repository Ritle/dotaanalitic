-- PostgreSQL16. Administrative psql -X -v ON_ERROR_STOP=1
-- Required variables: expected_database, operator_role. No passwords or data writes.
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('preparation.expected_database', :'expected_database', true);
SELECT set_config('preparation.operator_role', :'operator_role', true);
DO $$
DECLARE target_operator text := current_setting('preparation.operator_role');
BEGIN
 IF current_database() <> current_setting('preparation.expected_database') THEN
  RAISE EXCEPTION 'preparation_reader_wrong_database';
 END IF;
 IF target_operator IN ('dota_operations_sync','dota_preparation_reader') OR target_operator LIKE 'pg_%'
  OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=target_operator AND rolcanlogin AND NOT
   (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN
  RAISE EXCEPTION 'preparation_reader_operator_invalid';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='dota_preparation_reader') THEN
  CREATE ROLE dota_preparation_reader NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='dota_preparation_reader' AND
  (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
  OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member='dota_preparation_reader'::regrole)
  OR EXISTS(SELECT 1 FROM pg_class WHERE relowner='dota_preparation_reader'::regrole)
  OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner='dota_preparation_reader'::regrole)
  OR EXISTS(SELECT 1 FROM information_schema.role_table_grants WHERE grantee='dota_preparation_reader')
  OR EXISTS(SELECT 1 FROM information_schema.role_column_grants WHERE grantee='dota_preparation_reader' AND privilege_type<>'SELECT')
  OR has_database_privilege('dota_preparation_reader',current_database(),'CREATE')
  OR has_schema_privilege('dota_preparation_reader','public','CREATE')
  OR has_column_privilege('dota_preparation_reader','public.app_users','password_hash','SELECT') THEN
  RAISE EXCEPTION 'preparation_reader_existing_role_unsafe';
 END IF;
END $$;

GRANT CONNECT ON DATABASE :"expected_database" TO dota_preparation_reader;
GRANT USAGE ON SCHEMA public TO dota_preparation_reader;
GRANT SELECT(id,is_active,account_role) ON public.app_users TO dota_preparation_reader;
GRANT SELECT(id,opendota_team_id) ON public.teams TO dota_preparation_reader;
GRANT SELECT(id,owner_user_id,provider_team_id,team_id,revision,binding,request,recorded_at)
 ON public.expected_roster_catalogue_bindings TO dota_preparation_reader;
GRANT SELECT(id,owner_user_id,team_id,revision,lineup,request,confirmed_at)
 ON public.owner_lineup_templates TO dota_preparation_reader;
GRANT SELECT(id,owner_user_id,external_player_id,player_id,account_id)
 ON public.provider_player_links TO dota_preparation_reader;
GRANT SELECT(id,player_id,provider,external_account_id,link_status,event_at,known_at,fetched_at,evidence_ref,source)
 ON public.player_account_evidence TO dota_preparation_reader;
GRANT SELECT(id,player_id,provider,external_account_id,link_status,observed_at,evidence_ref,verified_at)
 ON public.player_external_accounts TO dota_preparation_reader;

-- No future/default grants and no installation of the authority schema.
DO $$ BEGIN
 IF to_regclass('preparation_authority.decisions') IS NOT NULL AND to_regclass('preparation_authority.heads') IS NOT NULL THEN
  GRANT USAGE ON SCHEMA preparation_authority TO dota_preparation_reader;
  GRANT SELECT(owner_id,tournament_id,provider_team_id,revision,origin,selection,recorded_at)
   ON preparation_authority.decisions TO dota_preparation_reader;
  GRANT SELECT(owner_id,tournament_id,provider_team_id,revision)
   ON preparation_authority.heads TO dota_preparation_reader;
  IF to_regclass('preparation_authority.pc1_general_templates') IS NOT NULL THEN
   GRANT SELECT(owner_id,provider_team_id,binding_revision,bound_at,role_revision,roles_confirmed_at,accounts,lineup)
    ON preparation_authority.pc1_general_templates TO dota_preparation_reader;
  END IF;
 END IF;
END $$;
-- Membership must be explicitly assumed, never inherited by ordinary operator sessions.
GRANT dota_preparation_reader TO :"operator_role" WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR dota_preparation_reader FROM :"operator_role";
COMMIT;
