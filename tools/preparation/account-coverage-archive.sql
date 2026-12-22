-- Run read-only on dota_descriptive_history. No candidate list leaves the operator.
-- Only map IDs, slots and raw Steam32s, never player aliases or outcomes.
WITH rows AS (
  SELECT m.id, json_agg(json_build_array(p.player_slot,p.source_account_id::text)
    ORDER BY p.player_slot) AS slots
  FROM matches m JOIN match_players p ON p.match_id=m.id
  WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.radiant_win IS NOT NULL
    AND m.duration_seconds>0 AND m.started_at<now()
    AND m.started_at+make_interval(secs=>m.duration_seconds)<=now()
    AND p.source_account_id BETWEEN 1 AND 4294967294
    AND (p.player_slot BETWEEN 0 AND 4 OR p.player_slot BETWEEN 128 AND 132)
  GROUP BY m.id
  HAVING count(DISTINCT p.source_account_id)=count(*) AND count(DISTINCT p.player_slot)=count(*)
)
SELECT json_build_object('format','descriptive-pro-slots-v1','checkedAt',now(),
  'maps',coalesce(json_agg(json_build_array(id::text,slots) ORDER BY id),'[]'::json))
FROM rows
HAVING EXISTS(SELECT FROM descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1);
