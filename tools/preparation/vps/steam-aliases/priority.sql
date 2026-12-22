\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$
BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage'
   AND current_database() !~ '^prep_trial_[a-f0-9]{16}$') THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
CREATE VIEW steam_aliases.schedule WITH (security_barrier=true) AS
 SELECT DISTINCT ON(page) page,body,digest,fetched_at
 FROM (
  SELECT 1 AS page,id,snapshot_text AS body,snapshot_sha256 AS digest,fetched_at,recorded_at
  FROM schedule_feed.pages
  UNION ALL
  SELECT page,id,body,digest,fetched_at,recorded_at FROM preparation_authority.extra_pages
  WHERE page BETWEEN 2 AND 5
 ) pages
 WHERE fetched_at>now()-interval '5 minutes' AND fetched_at<=recorded_at AND recorded_at<=now()
 ORDER BY page,fetched_at DESC,id DESC;
REVOKE ALL ON steam_aliases.schedule FROM PUBLIC;
GRANT SELECT ON steam_aliases.schedule TO "dota-history-fill";
COMMIT;
