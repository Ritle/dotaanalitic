-- Install in the private registry database as the cluster administrator.
BEGIN;
SELECT 'CREATE ROLE "dota-h3-replay" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dota-h3-replay') \gexec
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_authid
        WHERE rolname = 'dota-h3-replay' AND rolcanlogin AND rolpassword IS NULL
          AND NOT (rolsuper OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) OR EXISTS (
        SELECT FROM pg_auth_members WHERE member = 'dota-h3-replay'::regrole
    ) THEN
        RAISE EXCEPTION 'Unexpected privileges on the H3 replay registry reader';
    END IF;
END
$$;
ALTER ROLE "dota-h3-replay" SET default_transaction_read_only = on;
GRANT CONNECT ON DATABASE dota_registry TO "dota-h3-replay";
GRANT USAGE ON SCHEMA public TO "dota-h3-replay";
GRANT SELECT (sha256, body) ON public.research_artifacts TO "dota-h3-replay";
COMMIT;
