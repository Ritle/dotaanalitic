\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='4s';
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR NOT EXISTS (SELECT FROM public.schema_migrations WHERE filename='114_preparation_request_cache.sql'
    AND checksum='16eca4bb9e7ccaaa7849c2d6630f367dedbf40055bfbb37e98b6c4dc2fc70047')
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
-- Auxiliary VPS cache only. No changes to application tables or sync rights.
CREATE SCHEMA tournament_maps;
REVOKE ALL ON SCHEMA tournament_maps FROM PUBLIC;
CREATE VIEW tournament_maps.active WITH (security_barrier=true) AS
 SELECT DISTINCT s.stage::text stage,m#>>'{league,name}' league,m#>>'{eventSeries,name}' edition
 FROM preparation_authority.stage_scope s
 LEFT JOIN preparation_authority.extra_pages e ON e.id=s.extra_id
 LEFT JOIN schedule_feed.pages p ON p.id=s.schedule_id
 CROSS JOIN LATERAL jsonb_array_elements(coalesce(e.body,p.snapshot_text)::jsonb->'data') m
 WHERE s.watch_until>statement_timestamp() AND s.failure IS NULL
 AND m#>>'{tournament,providerTournamentId}'=s.stage::text
 AND m#>>'{league,name}' IS NOT NULL AND m#>>'{eventSeries,name}' IS NOT NULL;
CREATE TABLE tournament_maps.directory (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), checked timestamptz NOT NULL,
 entries jsonb NOT NULL CHECK(jsonb_typeof(entries)='array'));
CREATE TABLE tournament_maps.cache (
 league_id bigint PRIMARY KEY CHECK(league_id>0), checked timestamptz NOT NULL,
 body text NOT NULL CHECK(octet_length(body)<2000000),digest text NOT NULL CHECK(digest=encode(sha256(convert_to(body,'UTF8')),'hex')));
CREATE TABLE tournament_maps.selection (
 stage bigint PRIMARY KEY CHECK(stage>0),league text NOT NULL,edition text NOT NULL,league_id bigint NOT NULL CHECK(league_id>0));
CREATE TABLE tournament_maps.retry (league_id bigint PRIMARY KEY,after_at timestamptz NOT NULL);
CREATE VIEW tournament_maps.available WITH (security_barrier=true) AS
 SELECT s.stage::text stage,c.league_id::text league_id,c.checked,c.body,c.digest
 FROM tournament_maps.active a JOIN tournament_maps.selection s
 ON a.stage=s.stage::text AND a.league=s.league AND a.edition=s.edition
 JOIN tournament_maps.cache c USING(league_id)
 WHERE c.checked BETWEEN statement_timestamp()-interval '6 hours' AND statement_timestamp();
REVOKE ALL ON ALL TABLES IN SCHEMA tournament_maps FROM PUBLIC;
GRANT USAGE ON SCHEMA tournament_maps TO "dota-history-fill",dota_operations_sync;
GRANT SELECT ON tournament_maps.active TO "dota-history-fill";
GRANT SELECT,INSERT,UPDATE ON tournament_maps.directory,tournament_maps.cache,tournament_maps.retry TO "dota-history-fill";
GRANT SELECT,INSERT,DELETE ON tournament_maps.selection TO "dota-history-fill";
GRANT SELECT ON tournament_maps.available TO dota_operations_sync;
DO $$ BEGIN
 IF has_table_privilege('dota_operations_sync','tournament_maps.cache','SELECT,INSERT,UPDATE,DELETE')
 OR has_table_privilege('dota_operations_sync','tournament_maps.available','INSERT,UPDATE,DELETE')
 OR has_table_privilege('dota-history-fill','tournament_maps.active','INSERT,UPDATE,DELETE')
 THEN RAISE EXCEPTION 'unsafe_access'; END IF;
END $$;
COMMIT;
