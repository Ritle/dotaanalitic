\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
DO $$ BEGIN
 IF session_user<>'postgres' OR current_user<>'postgres' OR
  (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_database_or_installer'; END IF;
 IF (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname='preparation_authority')
  IS DISTINCT FROM 'dota_operations_loader' THEN RAISE EXCEPTION 'wrong_schema_owner'; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='dota-preparation' AND NOT
  (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
  OR pg_has_role('dota-preparation','dota_operations_loader','MEMBER')
 THEN RAISE EXCEPTION 'invalid_worker_role'; END IF;
END $$;
SET LOCAL ROLE dota_operations_loader;
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF (SELECT max(filename) FROM public.schema_migrations) NOT IN
  ('117_account_five_worker.sql','118_account_role_jobs.sql') OR
  (SELECT checksum FROM public.schema_migrations WHERE filename='117_account_five_worker.sql')
  IS DISTINCT FROM 'a0524df2b2f2c2eb753372728baa800570ea51760db6554eb346f0359cc3020b'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
 IF EXISTS(SELECT FROM public.schema_migrations WHERE filename='118_account_role_jobs.sql' AND checksum<>'63acfd43b12d95434c8d31c7643515f58397a6355682494735818fea90425c94')
 THEN RAISE EXCEPTION 'migration_checksum_changed'; END IF;
END $$;
SELECT NOT EXISTS(SELECT FROM public.schema_migrations WHERE filename='118_account_role_jobs.sql') AS apply_migration \gset
\if :apply_migration
\ir 118_account_role_jobs.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('118_account_role_jobs.sql','63acfd43b12d95434c8d31c7643515f58397a6355682494735818fea90425c94');
\endif
GRANT SELECT,INSERT,UPDATE ON preparation_authority.account_role_jobs TO "dota-preparation";
GRANT SELECT ON preparation_authority.account_role_jobs TO dota_registry_pc1,dota_registry_pc2;
GRANT SELECT,INSERT,UPDATE ON public.role_profile_stratz_quota TO "dota-preparation";
DO $$ BEGIN
 IF has_table_privilege('dota-preparation','preparation_authority.account_five_selections','INSERT,UPDATE,DELETE,TRUNCATE')
  OR has_any_column_privilege('dota-preparation','preparation_authority.account_five_selections','INSERT,UPDATE')
  OR has_table_privilege('dota_registry_pc1','preparation_authority.account_role_jobs','INSERT,UPDATE,DELETE,TRUNCATE')
  OR has_table_privilege('dota_registry_pc2','preparation_authority.account_role_jobs','INSERT,UPDATE,DELETE,TRUNCATE')
  OR has_table_privilege('dota_operations_sync','preparation_authority.account_role_jobs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
 THEN RAISE EXCEPTION 'unsafe_role_cache_grants'; END IF;
END $$;
COMMIT;
