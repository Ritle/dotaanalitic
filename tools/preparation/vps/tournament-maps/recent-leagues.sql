\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(20635,750);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 OR to_regclass('tournament_maps.valve_state') IS NULL OR to_regclass('tournament_maps.opendota_available') IS NULL
 THEN RAISE EXCEPTION 'wrong_environment'; END IF;
END $$;
-- Private grid and slot receipts never leave the collector. No stage or fixture join.
CREATE OR REPLACE VIEW tournament_maps.recent_leagues WITH (security_barrier=true) AS
 WITH source AS MATERIALIZED (
  SELECT league_id::text, grid#>>'{source,fetchedAt}' AS fetched, grid#>>'{source,payloadSha256}' AS sha,
    grid#>>'{review,body}' AS body, grid#>>'{review,digest}' AS digest
  FROM tournament_maps.valve_state WHERE league_id=20277 AND season_id='epl-sea-21'
 )
 SELECT league_id,(body::jsonb->>'checkedAt')::timestamptz AS checked,body,digest
 FROM source
 WHERE octet_length(body)<2000000 AND digest=encode(sha256(convert_to(body,'UTF8')),'hex')
 AND body::jsonb->>'leagueId'=league_id
 AND body::jsonb->>'startsAt'='2026-12-07T16:00:00.000Z' AND body::jsonb->>'endsAt'='2026-12-27T16:00:00.000Z'
 AND body::jsonb#>>'{grid,payloadSha256}'=sha AND body::jsonb#>>'{grid,fetchedAt}'=fetched
 AND fetched::timestamptz>=statement_timestamp()-interval '6 hours'
 AND (body::jsonb->>'checkedAt')::timestamptz BETWEEN fetched::timestamptz AND statement_timestamp();
REVOKE ALL ON tournament_maps.recent_leagues FROM PUBLIC;
GRANT SELECT ON tournament_maps.recent_leagues TO dota_operations_sync;
DO $$ BEGIN
 IF has_table_privilege('dota_operations_sync','tournament_maps.valve_state','SELECT,INSERT,UPDATE,DELETE')
 OR has_table_privilege('dota_operations_sync','tournament_maps.recent_leagues','INSERT,UPDATE,DELETE')
 OR NOT has_table_privilege('dota_operations_sync','tournament_maps.recent_leagues','SELECT')
 THEN RAISE EXCEPTION 'unsafe_access'; END IF;
END $$;
COMMIT;
