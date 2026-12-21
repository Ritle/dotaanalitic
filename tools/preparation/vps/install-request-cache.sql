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
 IF (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '113_preparation_snapshots.sql'
 OR (SELECT checksum FROM public.schema_migrations WHERE filename='113_preparation_snapshots.sql')
    IS DISTINCT FROM '515f1b89804ef771bd5d79c901b0f0ddc2dc645e7993ddb6e4b2d11074fc68c0'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
END $$;
\ir 114_preparation_request_cache.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('114_preparation_request_cache.sql',:'checksum');
GRANT SELECT ON preparation_authority.current_requests TO dota_operations_sync;
GRANT EXECUTE ON FUNCTION preparation_authority.cache_request(text,text) TO dota_operations_sync;
DO $$ DECLARE reader text;
BEGIN
 FOREACH reader IN ARRAY ARRAY['dota_operations_sync','dota_registry_pc1','dota_registry_pc2'] LOOP
  IF NOT has_schema_privilege(reader,'preparation_authority','USAGE')
     OR has_table_privilege(reader,'preparation_authority.current_requests','SELECT')<>(reader='dota_operations_sync')
     OR has_function_privilege(reader,'preparation_authority.cache_request(text,text)','EXECUTE')<>(reader='dota_operations_sync')
     OR has_table_privilege(reader,'preparation_authority.current_requests','INSERT,UPDATE,DELETE')
     OR has_table_privilege(reader,'preparation_authority.request_cache','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  THEN RAISE EXCEPTION 'unsafe_request_cache_access'; END IF;
 END LOOP;
END $$;
COMMIT;
