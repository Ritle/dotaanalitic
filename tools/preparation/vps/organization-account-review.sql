-- psql with ON_ERROR_STOP. The operator reads two snapshots, never writes.
-- Transfer only the requested stage's team names between databases.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout='30s';
SELECT coalesce(jsonb_agg(DISTINCT t->>'name'),'[]') AS org_labels
FROM preparation_authority.worker_results w
JOIN preparation_authority.worker_rosters r ON r.id=w.receipt_id AND r.stage=w.stage
CROSS JOIN LATERAL jsonb_array_elements(r.body::jsonb->'data') t
WHERE w.stage=:stage AND w.status='review' AND 'account_link_missing'=ANY(w.reasons)
  AND t->>'providerTeamId'=w.provider_team_id::text
\gset
WITH coverage(input) AS (
-- ALIAS_SELECT
)
SELECT jsonb_build_object('stage',:'stage','labels',:'org_labels'::jsonb,'coverage',input,
  'leagues',coalesce((SELECT jsonb_agg(l) FROM (
    SELECT league_id::text,checked,body,digest FROM tournament_maps.recent_leagues
    WHERE checked<=now() AND checked>now()-interval '30 days' ORDER BY league_id
  ) l),'[]'))
FROM coverage;
ROLLBACK;

\connect dota_descriptive_history
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout='30s';
WITH labels AS (
  SELECT lower(btrim(normalize(value,NFKC)) COLLATE "und-x-icu") AS label
  FROM jsonb_array_elements_text(:'org_labels'::jsonb)
), archive AS (
  SELECT m.id::text AS map,s.side,s.name,s.org,s.nested_id,
    m.started_at,r.fetched_at,r.payload_sha256 AS digest,r.source_payload->>'leagueid' AS league,
    r.source_payload->>'match_id' AS source_map,r.provider_match_id::text AS provider_map,
    to_timestamp((r.source_payload->>'start_time')::double precision) AS source_start,
    (SELECT json_agg(json_build_array(p.player_slot,p.source_account_id::text) ORDER BY p.player_slot)
      FROM match_players p WHERE p.match_id=m.id) AS slots,
    (SELECT json_agg(json_build_array((p->>'player_slot')::int,p->>'account_id') ORDER BY (p->>'player_slot')::int)
      FROM jsonb_array_elements(r.source_payload->'players') p) AS source_slots
  FROM matches m JOIN provider_ingest_receipts r ON r.canonical_match_id=m.id
  CROSS JOIN LATERAL (VALUES
    ('radiant',source_payload#>>'{radiant_team,name}',source_payload->>'radiant_team_id',source_payload#>>'{radiant_team,team_id}'),
    ('dire',source_payload#>>'{dire_team,name}',source_payload->>'dire_team_id',source_payload#>>'{dire_team,team_id}')
  ) s(side,name,org,nested_id)
  WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.radiant_win IS NOT NULL
    AND m.duration_seconds>0 AND m.started_at<now()
    AND m.started_at+make_interval(secs=>m.duration_seconds)<=now()
    AND r.provider='opendota' AND r.status='accepted' AND r.fetched_at<=now()
    AND lower(btrim(normalize(s.name,NFKC)) COLLATE "und-x-icu") IN (SELECT label FROM labels)
)
SELECT jsonb_build_object('checkedAt',now(),'readOnly',current_setting('transaction_read_only')='on',
  'sides',coalesce(jsonb_agg(archive ORDER BY map,side),'[]'))
FROM archive
HAVING EXISTS(SELECT FROM descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1);
ROLLBACK;
