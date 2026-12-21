\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '111_preparation_scope.sql'
 OR (SELECT checksum FROM public.schema_migrations WHERE filename='111_preparation_scope.sql')
    IS DISTINCT FROM 'bcd8e3b3be6c84069499f8075a5744e05f352fc4ac5e77b4ac68fcf697057f22'
 THEN RAISE EXCEPTION 'wrong_operations_database'; END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-history-fill') THEN
   CREATE ROLE "dota-history-fill" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-history-fill' AND rolcanlogin AND rolpassword IS NULL
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-history-fill'::regrole)
 THEN RAISE EXCEPTION 'unexpected_role'; END IF;
END $$;
SELECT current_database() AS target \gset
GRANT CONNECT ON DATABASE :"target" TO "dota-history-fill";
SET LOCAL ROLE dota_operations_loader;
\ir 112_preparation_gap_requests.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('112_preparation_gap_requests.sql',:'checksum');
GRANT USAGE ON SCHEMA preparation_authority TO "dota-history-fill";
GRANT SELECT ON preparation_authority.gap_requests TO "dota-history-fill";
COMMIT;
