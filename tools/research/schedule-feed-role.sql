\set ON_ERROR_STOP on
SELECT 'CREATE ROLE "dota-schedule" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dota-schedule') \gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname='dota-schedule' AND rolcanlogin AND rolpassword IS NULL
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member='dota-schedule'::regrole)
    THEN RAISE EXCEPTION 'unexpected schedule role'; END IF;
END $$;
