\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$
BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage'
   AND current_database() !~ '^prep_trial_[a-f0-9]{16}$') THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
CREATE SCHEMA steam_aliases;
REVOKE ALL ON SCHEMA steam_aliases FROM PUBLIC;

-- Include only the most recent receipt and its own per-team review results.
CREATE VIEW steam_aliases.rosters WITH (security_barrier=true) AS
 SELECT s.stage::text AS stage,w.body,w.digest,w.fetched_at,
  array_agg(r.provider_team_id::text ORDER BY r.provider_team_id) AS teams
 FROM preparation_authority.stage_scope s
 CROSS JOIN LATERAL (SELECT id,body,digest,fetched_at,recorded_at
  FROM preparation_authority.worker_rosters WHERE stage=s.stage
  ORDER BY fetched_at DESC,id DESC LIMIT 1) w
 JOIN preparation_authority.worker_results r ON r.stage=s.stage AND r.receipt_id=w.id
 WHERE s.watch_until>now() AND s.failure IS NULL AND w.fetched_at>now()-interval '1 hour'
 AND w.fetched_at<=w.recorded_at AND w.recorded_at<=now() AND r.status='review'
 AND r.reasons && ARRAY['account_link_missing','five_requires_selection','entrant_overlap','saved_five_changed']
 GROUP BY s.stage,w.body,w.digest,w.fetched_at;

CREATE VIEW steam_aliases.linked WITH (security_barrier=true) AS
 WITH links AS (
  SELECT DISTINCT ON(owner_user_id,external_player_id) external_player_id::text AS player,account_id::text AS account
  FROM public.provider_player_links ORDER BY owner_user_id,external_player_id,id DESC
 ), bindings AS (
  SELECT DISTINCT ON(owner_user_id,provider_team_id) binding->'players' AS players
  FROM public.expected_roster_catalogue_bindings ORDER BY owner_user_id,provider_team_id,revision DESC
 ), saved AS (
  SELECT players FROM bindings UNION ALL SELECT accounts FROM preparation_authority.current_general_lineups
 )
 SELECT player,account FROM links UNION
 SELECT p->>'providerPlayerId',p->>'accountId' FROM saved CROSS JOIN LATERAL jsonb_array_elements(players) p
 WHERE NOT EXISTS(SELECT FROM links WHERE player=p->>'providerPlayerId');

CREATE VIEW steam_aliases.receipts WITH (security_barrier=true) AS
 SELECT stage::text,league_id::text,body,digest,checked FROM tournament_maps.available WHERE checked<=now()
 UNION ALL SELECT NULL::text,league_id::text,body,digest,checked FROM tournament_maps.recent_leagues WHERE checked<=now();

CREATE TABLE steam_aliases.provider_quotas (
 LIKE public.provider_quotas INCLUDING ALL,
 CHECK(provider='steam-aliases')
);
CREATE TABLE steam_aliases.checks (
 account_id text PRIMARY KEY CHECK(account_id ~ '^[1-9][0-9]{0,9}$' AND account_id::bigint<=4294967295),
 checked_at timestamptz, matches text[] NOT NULL DEFAULT '{}' CHECK(cardinality(matches)<=10),
 retry_at timestamptz NOT NULL, failures smallint NOT NULL DEFAULT 0 CHECK(failures BETWEEN 0 AND 4)
);
CREATE VIEW steam_aliases.available WITH (security_barrier=true) AS
 SELECT account_id,checked_at,matches FROM steam_aliases.checks
 WHERE checked_at<=now() AND checked_at>now()-interval '24 hours' AND cardinality(matches)>0;
REVOKE ALL ON ALL TABLES IN SCHEMA steam_aliases FROM PUBLIC;
GRANT USAGE ON SCHEMA steam_aliases TO "dota-history-fill",dota_operations_sync;
GRANT SELECT ON steam_aliases.available TO dota_operations_sync;
GRANT SELECT ON steam_aliases.rosters,steam_aliases.linked,steam_aliases.receipts TO "dota-history-fill";
GRANT SELECT,INSERT,UPDATE ON steam_aliases.provider_quotas TO "dota-history-fill";
GRANT SELECT,INSERT,UPDATE,DELETE ON steam_aliases.checks TO "dota-history-fill";
COMMIT;
