-- Apply only to the private registry as the cluster administrator.
BEGIN;
SELECT 'CREATE ROLE "dota-h3-collection" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dota-h3-collection') \gexec
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_authid
        WHERE rolname = 'dota-h3-collection' AND rolcanlogin AND rolpassword IS NULL
          AND NOT (rolsuper OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) OR EXISTS (
        SELECT FROM pg_auth_members WHERE member = 'dota-h3-collection'::regrole
    ) THEN
        RAISE EXCEPTION 'Unexpected privileges on the H3 collection reader';
    END IF;
END
$$;
ALTER ROLE "dota-h3-collection" SET default_transaction_read_only = on;
GRANT CONNECT ON DATABASE dota_registry TO "dota-h3-collection";
GRANT USAGE ON SCHEMA public TO "dota-h3-collection";
GRANT SELECT (sha256, body) ON public.research_artifacts TO "dota-h3-collection";
COMMIT;
