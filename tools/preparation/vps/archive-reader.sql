\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF current_user<>'postgres' OR current_database()<>'dota_descriptive_history'
 OR NOT EXISTS(SELECT 1 FROM public.descriptive_archive_control WHERE singleton AND revision=1 AND purpose='descriptive-only')
 THEN RAISE EXCEPTION 'wrong_archive'; END IF;
END $$;
GRANT CONNECT ON DATABASE dota_descriptive_history TO "dota-preparation";
SET LOCAL ROLE dota_descriptive_owner;
GRANT USAGE ON SCHEMA public TO "dota-preparation";
GRANT SELECT ON public.descriptive_archive_control,public.matches,public.match_players TO "dota-preparation";
-- Only the OpenDota fields used by the role heuristic cross this boundary.
\ir role-receipts.sql
GRANT SELECT ON public.preparation_role_receipts TO "dota-preparation";
DO $$ BEGIN
 IF has_table_privilege('dota-preparation','public.provider_ingest_receipts','SELECT,INSERT,UPDATE,DELETE')
 OR has_table_privilege('dota-preparation','public.match_players','INSERT,UPDATE,DELETE')
 OR has_table_privilege('dota-preparation','public.matches','INSERT,UPDATE,DELETE')
 THEN RAISE EXCEPTION 'unsafe_archive_grants'; END IF;
END $$;
COMMIT;
