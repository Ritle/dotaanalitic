\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
SET LOCAL ROLE dota_operations_loader;
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '109_preparation_worker.sql'
 OR (SELECT checksum FROM public.schema_migrations WHERE filename='109_preparation_worker.sql')
    IS DISTINCT FROM 'a45ecdfd0f5c4726645a2b40e57e82dc4fa473f22197eb2c0612dda36b96d112'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
END $$;
\ir 110_preparation_history.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('110_preparation_history.sql',:'checksum');
GRANT SELECT,INSERT,UPDATE ON preparation_authority.history_coverage TO "dota-preparation";
GRANT SELECT ON preparation_authority.history_status TO dota_registry_pc1,dota_registry_pc2;
COMMIT;
