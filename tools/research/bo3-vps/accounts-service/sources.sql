\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dota_registry' OR current_user<>'postgres'
    THEN RAISE EXCEPTION 'wrong database'; END IF;
END $$;
GRANT CONNECT ON DATABASE dota_registry TO "dota-bo3-accounts";
SET LOCAL ROLE dota_registry_owner;
CREATE SCHEMA IF NOT EXISTS bo3_accounts;
-- Only the catalogue and the PC2 roster publication, including their receipts.
-- A pointer alone cannot make unrelated registry blobs readable by this role.
CREATE OR REPLACE VIEW bo3_accounts.sources WITH (security_barrier=true) AS
WITH prefixes(kind,prefix) AS (VALUES
 ('catalogue',convert_to('{"format":"shared-research-report-v1","name":"dota-team-player-catalogue-', 'UTF8')),
 ('peer',convert_to('{"format":"shared-research-report-v1","name":"shared-confirmed-lineups-v1-pc2.json"', 'UTF8'))
), pointers AS MATERIALIZED (
 SELECT kind,r.sha256,r.stored_at,r.body
 FROM public.research_artifacts r CROSS JOIN prefixes
 WHERE CASE WHEN octet_length(r.body)<=4096 THEN substring(r.body FROM 1 FOR octet_length(prefix)) END=prefix
)
SELECT p.kind,p.sha256 AS "indexSha",p.stored_at AS published,p.body AS index,
       to_char(p.stored_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "publishedAt",
       a.body
FROM pointers p JOIN public.research_artifacts a
 ON a.sha256=(convert_from(p.body,'UTF8')::jsonb->>'sha256') AND a.stored_at<=p.stored_at
WHERE CASE WHEN octet_length(a.body)<=16777216 THEN
  CASE p.kind WHEN 'catalogue' THEN
   convert_from(a.body,'UTF8')::jsonb->>'format'='shared-team-player-catalogue-v1'
  ELSE substring(a.body FROM 1 FOR 55)=convert_to('{"format":"shared-confirmed-lineups-v1","origin":"pc2",','UTF8') END END;
GRANT USAGE ON SCHEMA bo3_accounts TO "dota-bo3-accounts";
GRANT SELECT ON bo3_accounts.sources TO "dota-bo3-accounts";
COMMIT;
