\set ON_ERROR_STOP on
-- Package beside unchanged migration 117. Install before updating the worker code.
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
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='dota-preparation' AND NOT
      (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    OR pg_has_role('dota-preparation','dota_operations_loader','MEMBER')
 THEN RAISE EXCEPTION 'invalid_worker_role'; END IF;
END $$;
SET LOCAL ROLE dota_operations_loader;
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF (SELECT max(filename) FROM public.schema_migrations) NOT IN
     ('116_account_five_selections.sql','117_account_five_worker.sql') OR
    (SELECT checksum FROM public.schema_migrations WHERE filename='116_account_five_selections.sql')
     IS DISTINCT FROM '9e89c92dd4adce3f79d78e9c58cb6c2612982635e282bcb83e0a7eaa96e1d608'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
 IF EXISTS(SELECT FROM public.schema_migrations WHERE filename='117_account_five_worker.sql'
     AND checksum<>'a0524df2b2f2c2eb753372728baa800570ea51760db6554eb346f0359cc3020b')
 THEN RAISE EXCEPTION 'migration_checksum_changed'; END IF;
END $$;
SELECT NOT EXISTS(SELECT FROM public.schema_migrations WHERE filename='117_account_five_worker.sql') AS apply_migration \gset
\if :apply_migration
\ir 117_account_five_worker.sql
INSERT INTO public.schema_migrations(filename,checksum)
 VALUES('117_account_five_worker.sql','a0524df2b2f2c2eb753372728baa800570ea51760db6554eb346f0359cc3020b');
\endif
GRANT SELECT ON preparation_authority.account_five_selections TO "dota-preparation";
GRANT SELECT ON preparation_authority.current_history_demands TO "dota-preparation",dota_registry_pc1,dota_registry_pc2;
DO $$ BEGIN
 IF has_table_privilege('dota-preparation','preparation_authority.account_five_selections','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
   OR has_any_column_privilege('dota-preparation','preparation_authority.account_five_selections','INSERT,UPDATE')
 THEN RAISE EXCEPTION 'unexpected_account_five_background_writer'; END IF;
 IF has_table_privilege('dota_operations_sync','preparation_authority.account_five_selections','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_any_column_privilege('dota_operations_sync','preparation_authority.account_five_selections','SELECT,INSERT,UPDATE')
   OR has_table_privilege('dota_operations_sync','preparation_authority.current_history_demands','SELECT')
 THEN RAISE EXCEPTION 'unexpected_sync_access'; END IF;
 IF EXISTS(SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE c.oid IN ('preparation_authority.account_five_selections'::regclass,'preparation_authority.current_history_demands'::regclass)
   AND a.grantee=0)
 THEN RAISE EXCEPTION 'unexpected_public_access'; END IF;
END $$;
COMMIT;
