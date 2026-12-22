-- Aggregate field availability only. Do not equate profile names at fetch time
-- with historical aliases or export player IDs, names, drafts or outcomes.
WITH eligible AS (
  SELECT id FROM matches
  WHERE is_pro IS TRUE AND ingest_state <> 'conflict'
    AND radiant_win IS NOT NULL AND duration_seconds > 0
    AND started_at >= date_trunc('year', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    AND started_at < now() AND started_at + make_interval(secs => duration_seconds) <= now()
), slots AS (
  SELECT count(*) AS slots, count(mp.source_account_id) AS with_account,
    count(NULLIF(btrim(mp.player_name_snapshot), '')) AS with_name
  FROM eligible e JOIN match_players mp ON mp.match_id = e.id
), receipts AS (
  SELECT count(DISTINCT r.canonical_match_id) AS maps_with_projection,
    count(*) AS projected_slots,
    count(*) FILTER (WHERE NULLIF(btrim(p->>'name'), '') IS NOT NULL OR
      NULLIF(btrim(p->>'personaname'), '') IS NOT NULL OR
      NULLIF(btrim(p->>'player_name'), '') IS NOT NULL) AS projected_with_name
  FROM eligible e JOIN provider_ingest_receipts r ON r.canonical_match_id = e.id
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.source_payload->'players')='array'
    THEN r.source_payload->'players' ELSE '[]'::jsonb END) p
  WHERE r.provider='opendota' AND r.status IN ('accepted','partial') AND r.fetched_at <= now()
)
SELECT now() AS checked_at, (SELECT count(*) FROM eligible) AS maps, slots.*, receipts.*
FROM slots CROSS JOIN receipts;
