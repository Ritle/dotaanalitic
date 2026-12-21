\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_descriptive_history' AND current_database() !~ '^codex_descriptive_[a-f0-9]{16}$')
 OR to_regclass('public.app_users') IS NOT NULL
 OR NOT EXISTS(SELECT FROM public.descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1)
 THEN RAISE EXCEPTION 'wrong_archive'; END IF;
END $$;
SELECT current_database() AS target \gset
GRANT CONNECT ON DATABASE :"target" TO "dota-history-fill";
SET LOCAL ROLE dota_descriptive_owner;
\ir schema.sql
GRANT USAGE ON SCHEMA public TO "dota-history-fill";
GRANT SELECT ON descriptive_archive_control,descriptive_feed_allowed_maps,matches,match_players,provider_ingest_receipts TO "dota-history-fill";
GRANT SELECT,INSERT,UPDATE ON history_gap_index,history_gap_attempts,provider_quotas TO "dota-history-fill";
GRANT INSERT ON history_gap_cycles,matches,match_players,provider_ingest_receipts TO "dota-history-fill";
GRANT USAGE ON SEQUENCE provider_ingest_receipts_id_seq TO "dota-history-fill";
GRANT SELECT ON history_gap_cycles TO dota_registry_pc1,dota_registry_pc2;
DO $$ BEGIN
 IF has_table_privilege('dota-history-fill','public.descriptive_feed_allowed_maps','INSERT,UPDATE,DELETE')
 OR has_table_privilege('dota-history-fill','public.matches','UPDATE,DELETE')
 THEN RAISE EXCEPTION 'unsafe_grant'; END IF;
END $$;
COMMIT;
