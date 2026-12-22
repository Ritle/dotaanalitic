\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$
BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage'
   AND current_database() !~ '^prep_trial_[a-f0-9]{16}$') THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
-- One short-lived inventory, refreshed even while the provider budget is exhausted.
CREATE TABLE steam_aliases.inventory (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 planned_at timestamptz NOT NULL DEFAULT now(),
 items jsonb NOT NULL CHECK(jsonb_typeof(items)='array')
);
ALTER TABLE steam_aliases.checks
 ADD COLUMN checked_queries text[] NOT NULL DEFAULT '{}',
 ADD COLUMN matched_queries text[] NOT NULL DEFAULT '{}';

CREATE VIEW steam_aliases.progress WITH (security_barrier=true) AS
 WITH limits AS (
  SELECT CASE WHEN month_used>=1600 THEN
     ((month_start AT TIME ZONE 'UTC')+interval '1 month') AT TIME ZONE 'UTC' END AS month_end,
   CASE WHEN day_used>=80 THEN day_start+interval '24 hours' END AS day_end,blocked_until
  FROM steam_aliases.provider_quotas WHERE provider='steam-aliases'
 ), queue AS (
  SELECT i.planned_at,a.scope,a.account_id,c.checked_at,c.retry_at,
   CASE
    WHEN c.checked_at<=now() AND c.checked_at>now()-interval '24 hours' THEN
     CASE WHEN a.query=ANY(c.matched_queries) THEN 'matched'
          WHEN a.query=ANY(c.checked_queries) THEN 'no_match' ELSE 'refresh' END
    WHEN c.retry_at>now() AND c.failures>0 THEN 'retry'
    WHEN c.retry_at>now() THEN 'checking'
    ELSE 'queued' END AS state
  FROM steam_aliases.inventory i
  CROSS JOIN LATERAL jsonb_to_recordset(i.items) AS a(scope text,account_id text,query text)
  LEFT JOIN steam_aliases.checks c USING(account_id)
 )
 SELECT scope,account_id,state,
  CASE WHEN state IN ('matched','no_match') THEN checked_at
       WHEN state IN ('retry','refresh') THEN retry_at END AS at_time,
  planned_at AS as_of,planned_at BETWEEN now()-interval '4 minutes' AND now() AS fresh,
  CASE WHEN resume>now() THEN CASE WHEN resume=month_end THEN 'month'
       WHEN resume=day_end THEN 'day' ELSE 'provider' END END AS pause,
  CASE WHEN resume>now() THEN resume END AS until_at
 FROM queue LEFT JOIN (SELECT *,greatest(month_end,day_end,blocked_until) AS resume FROM limits) q ON true;
REVOKE ALL ON steam_aliases.inventory,steam_aliases.progress FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON steam_aliases.inventory TO "dota-history-fill";
GRANT SELECT ON steam_aliases.progress TO dota_operations_sync;
COMMIT;
