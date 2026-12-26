\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF current_user<>'postgres' OR
 (current_database()<>'dota_descriptive_history' AND current_database() !~ '^codex_descriptive_[a-f0-9]{16}$')
 OR to_regclass('public.app_users') IS NOT NULL
 OR NOT EXISTS(SELECT FROM public.descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1)
 THEN RAISE EXCEPTION 'wrong_archive'; END IF;
END $$;
SET LOCAL ROLE dota_descriptive_owner;
\ir intake-schema.sql
GRANT USAGE ON SCHEMA history_intake TO "dota-history-fill";
GRANT SELECT,INSERT ON history_intake.maps TO "dota-history-fill";
GRANT SELECT,INSERT,UPDATE ON history_intake.attempts TO "dota-history-fill";
-- Abort the whole install if inherited/default grants would expose stored outcomes.
DO $$ BEGIN
 IF EXISTS(SELECT FROM pg_roles WHERE rolcanlogin AND NOT rolsuper
   AND rolname<>'dota-history-fill' AND
   (has_table_privilege(oid,'history_intake.maps','SELECT') OR
    has_table_privilege(oid,'history_intake.maps','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')))
 THEN RAISE EXCEPTION 'unsafe_intake_reader'; END IF;
 IF has_table_privilege('dota-history-fill','history_intake.maps','UPDATE,DELETE,TRUNCATE,TRIGGER')
 THEN RAISE EXCEPTION 'unsafe_intake_writer'; END IF;
END $$;
COMMIT;
