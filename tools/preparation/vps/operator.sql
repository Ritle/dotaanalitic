\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
 IF current_database()<>'dota_operations_stage' OR current_user<>'postgres'
   THEN RAISE EXCEPTION 'wrong_database'; END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-preparation') THEN
   CREATE ROLE "dota-preparation" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-preparation' AND rolcanlogin AND rolpassword IS NULL
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-preparation'::regrole)
    THEN RAISE EXCEPTION 'unexpected_worker_role'; END IF;
END $$;
GRANT CONNECT ON DATABASE dota_operations_stage TO "dota-preparation";
GRANT USAGE ON SCHEMA public TO "dota-preparation";
GRANT SELECT,INSERT(singleton),UPDATE(requests_used,hour_start,blocked_until,next_request_at)
 ON public.pandascore_request_quota TO "dota-preparation";
COMMIT;
