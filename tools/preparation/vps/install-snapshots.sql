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
 IF (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '112_preparation_gap_requests.sql'
 OR (SELECT checksum FROM public.schema_migrations WHERE filename='112_preparation_gap_requests.sql')
    IS DISTINCT FROM 'f91c0d67de102cc6edb47a08379f06cc54f4197a2d0e1ee9062d82196fb362f3'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
END $$;
\ir 113_preparation_snapshots.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('113_preparation_snapshots.sql',:'checksum');
GRANT USAGE ON SCHEMA preparation_authority TO dota_operations_sync;
GRANT SELECT ON preparation_authority.current_snapshots TO dota_operations_sync,dota_registry_pc1,dota_registry_pc2;
DO $$ DECLARE reader text;
BEGIN
 FOREACH reader IN ARRAY ARRAY['dota_operations_sync','dota_registry_pc1','dota_registry_pc2'] LOOP
  IF NOT has_schema_privilege(reader,'preparation_authority','USAGE')
     OR NOT has_table_privilege(reader,'preparation_authority.current_snapshots','SELECT')
     OR has_table_privilege(reader,'preparation_authority.current_snapshots','INSERT,UPDATE,DELETE')
     OR has_table_privilege(reader,'preparation_authority.extra_pages','SELECT')
     OR has_table_privilege(reader,'preparation_authority.worker_rosters','SELECT')
  THEN RAISE EXCEPTION 'unsafe_snapshot_access'; END IF;
 END LOOP;
END $$;
COMMIT;
