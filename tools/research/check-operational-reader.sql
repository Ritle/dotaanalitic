-- Run in dota_operations_stage as either workstation's read-only role.
SET TIME ZONE 'UTC';
DO $$ BEGIN
  IF current_database() <> 'dota_operations_stage'
    OR current_user NOT IN ('dota_registry_pc1', 'dota_registry_pc2')
    OR has_schema_privilege('public','CREATE')
    OR has_database_privilege(current_database(),'TEMP')
    OR has_column_privilege('public.app_users','password_hash','SELECT')
    OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='r' AND (
        has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
        OR has_any_column_privilege(c.oid,'INSERT,UPDATE'))) THEN
    RAISE EXCEPTION 'unexpected operator permissions';
  END IF;
END $$;
WITH revisions AS (
  SELECT 'five' AS kind, provider_team_id::text AS team, revision,
    jsonb_build_array(owner_user_id,recorded_at,binding) AS value FROM public.expected_roster_catalogue_bindings
  UNION ALL
  SELECT 'roles',team_id::text,revision,jsonb_build_array(owner_user_id,confirmed_at,lineup)
    FROM public.owner_lineup_templates
)
SELECT current_user AS reader, count(*) AS revisions,
  encode(sha256(convert_to(jsonb_agg(value ORDER BY kind COLLATE "C",team COLLATE "C",revision)::text,'UTF8')),'hex') AS revision_sha256
FROM revisions;
