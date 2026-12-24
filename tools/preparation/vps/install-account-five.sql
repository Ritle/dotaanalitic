\set ON_ERROR_STOP on
-- Package this file beside the verified, unchanged migration 116.
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
DO $$ BEGIN
 IF session_user<>'postgres' OR current_user<>'postgres' OR
    (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_database_or_installer'; END IF;
 IF (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname='preparation_authority')
    IS DISTINCT FROM 'dota_operations_loader'
 THEN RAISE EXCEPTION 'wrong_schema_owner'; END IF;
END $$;
SET LOCAL ROLE dota_operations_loader;
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE operator_name text;
BEGIN
 IF (SELECT max(filename) FROM public.schema_migrations) NOT IN
     ('115_preparation_stage_check.sql','116_account_five_selections.sql') OR
    (SELECT checksum FROM public.schema_migrations WHERE filename='115_preparation_stage_check.sql')
     IS DISTINCT FROM 'c389592458c5c8e73f64ad884e1210b89f7b0af1540f472edfb02649f590bc46'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
 IF EXISTS(SELECT FROM public.schema_migrations WHERE filename='116_account_five_selections.sql'
     AND checksum<>'9e89c92dd4adce3f79d78e9c58cb6c2612982635e282bcb83e0a7eaa96e1d608')
 THEN RAISE EXCEPTION 'migration_checksum_changed'; END IF;
 FOREACH operator_name IN ARRAY ARRAY['dota_registry_pc1','dota_registry_pc2'] LOOP
  IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname=operator_name AND rolcanlogin AND NOT
      (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
     OR pg_has_role(operator_name,'dota_operations_loader','MEMBER')
  THEN RAISE EXCEPTION 'invalid_account_five_operator'; END IF;
 END LOOP;
END $$;
SELECT NOT EXISTS(SELECT FROM public.schema_migrations WHERE filename='116_account_five_selections.sql') AS apply_migration \gset
\if :apply_migration
\ir 116_account_five_selections.sql
INSERT INTO public.schema_migrations(filename,checksum)
 VALUES('116_account_five_selections.sql','9e89c92dd4adce3f79d78e9c58cb6c2612982635e282bcb83e0a7eaa96e1d608');
\endif
REVOKE ALL ON preparation_authority.account_five_selections FROM PUBLIC,dota_registry_pc1,dota_registry_pc2;
GRANT USAGE ON SCHEMA preparation_authority TO dota_registry_pc1,dota_registry_pc2;
GRANT SELECT ON preparation_authority.account_five_selections TO dota_registry_pc1,dota_registry_pc2;
GRANT INSERT(tournament_id,provider_team_id,revision,request_id,request,selection)
 ON preparation_authority.account_five_selections TO dota_registry_pc1,dota_registry_pc2;
DO $$
DECLARE operator_name text;
BEGIN
 FOREACH operator_name IN ARRAY ARRAY['dota_registry_pc1','dota_registry_pc2'] LOOP
  IF has_table_privilege(operator_name,'preparation_authority.account_five_selections','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
   OR has_column_privilege(operator_name,'preparation_authority.account_five_selections','writer','INSERT')
   OR has_column_privilege(operator_name,'preparation_authority.account_five_selections','recorded_at','INSERT')
   OR has_any_column_privilege(operator_name,'preparation_authority.account_five_selections','UPDATE')
  THEN RAISE EXCEPTION 'excess_account_five_operator_rights'; END IF;
 END LOOP;
 FOREACH operator_name IN ARRAY ARRAY['dota-preparation','dota_operations_sync'] LOOP
  IF has_table_privilege(operator_name,'preparation_authority.account_five_selections','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_any_column_privilege(operator_name,'preparation_authority.account_five_selections','SELECT,INSERT,UPDATE')
  THEN RAISE EXCEPTION 'unexpected_account_five_background_writer'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT FROM pg_trigger WHERE tgrelid='preparation_authority.account_five_selections'::regclass
  AND tgname='account_five_immutable' AND tgenabled='O' AND NOT tgisinternal
  AND tgtype=58
  AND tgfoid='public.guard_ingest_evidence_immutable()'::regprocedure)
 THEN RAISE EXCEPTION 'missing_account_five_guard'; END IF;
END $$;
COMMIT;
