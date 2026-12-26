\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF current_user<>'postgres' OR current_database()<>'dota_descriptive_history'
 OR NOT EXISTS(SELECT FROM public.descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1)
 THEN RAISE EXCEPTION 'wrong_archive'; END IF;
END $$;
SET LOCAL ROLE dota_descriptive_owner;
CREATE OR REPLACE VIEW public.preparation_role_editions WITH(security_barrier=true) AS
 SELECT canonical_match_id id,source_payload->>'leagueid' league,fetched_at
 FROM public.provider_ingest_receipts WHERE status='accepted';
DO $$ BEGIN
 IF to_regclass('public.descriptive_valve_receipts') IS NOT NULL THEN
  EXECUTE $view$CREATE OR REPLACE VIEW public.preparation_role_editions WITH(security_barrier=true) AS
   SELECT canonical_match_id id,source_payload->>'leagueid' league,fetched_at
   FROM public.provider_ingest_receipts WHERE status='accepted'
   UNION ALL
   SELECT match_id id,(raw_body::jsonb)#>>'{tourney,league_id}' league,fetched_at
   FROM public.descriptive_valve_receipts WHERE status='accepted'
   AND payload_sha256=encode(sha256(convert_to(raw_body,'UTF8')),'hex')$view$;
 END IF;
END $$;
REVOKE ALL ON public.preparation_role_editions FROM PUBLIC;
GRANT SELECT ON public.preparation_role_editions TO "dota-preparation";
COMMIT;
