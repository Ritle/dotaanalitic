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
 IF (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '114_preparation_request_cache.sql'
 OR (SELECT checksum FROM public.schema_migrations WHERE filename='114_preparation_request_cache.sql')
    IS DISTINCT FROM '16eca4bb9e7ccaaa7849c2d6630f367dedbf40055bfbb37e98b6c4dc2fc70047'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
END $$;
\ir 115_preparation_stage_check.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('115_preparation_stage_check.sql',:'checksum');
COMMIT;
