-- Query the immutable receipts together. Either receipt can arrive first.
CREATE VIEW bo5_finalist_timing AS
WITH clock_receipts AS (
  SELECT c.*, scope_text::jsonb->'fixture' AS fixture, evidence_text::jsonb AS evidence
  FROM bo5_final_clocks c
), compared AS (
  SELECT coalesce(p.match_id,c.match_id) AS match_id,
    p.tournament_id, p.upper_team_id, p.lower_team_id,
    p.scheduled_at, p.bracket_fetched_at, p.recorded_at AS pair_recorded_at,
    p.schedule_sha, p.bracket_sha,
    c.edition_id, c.first_map_id, c.first_map_at, c.native_series_id,
    c.recorded_at AS clock_recorded_at, c.scope_sha, c.evidence_sha,
    CASE
      WHEN p.match_id IS NULL THEN 'no_observation'
      WHEN c.match_id IS NULL OR NOT isfinite(c.first_map_at) THEN 'clock_unverified'
      WHEN NOT isfinite(p.recorded_at) OR NOT isfinite(p.bracket_fetched_at) OR NOT isfinite(p.scheduled_at)
        THEN 'invalid_observation_clock'
      WHEN c.evidence->>'format' IS DISTINCT FROM 'bo5-final-clock-input-v1'
        OR c.evidence->>'scopeSha' IS DISTINCT FROM c.scope_sha
        OR c.fixture->>'matchId' IS DISTINCT FROM c.match_id::text
        OR c.fixture->>'editionId' IS DISTINCT FROM c.edition_id::text
        OR c.evidence#>>'{panda,match}' IS DISTINCT FROM c.match_id::text
        OR c.evidence#>>'{panda,edition}' IS DISTINCT FROM c.edition_id::text
        OR c.evidence#>>'{panda,stage}' IS NULL
        OR c.evidence#>>'{panda,stage}' IS DISTINCT FROM c.fixture->>'stageId'
        OR jsonb_typeof(c.evidence#>'{panda,teams}') IS DISTINCT FROM 'array'
        THEN 'identity_unverified'
      WHEN jsonb_array_length(c.evidence#>'{panda,teams}') < 2 THEN 'identity_unverified'
      WHEN c.fixture->>'stageId' <> p.tournament_id::text
        OR jsonb_array_length(c.evidence#>'{panda,teams}') <> 2
        OR NOT (c.evidence#>'{panda,teams}' @> jsonb_build_array(p.upper_team_id::text,p.lower_team_id::text))
        THEN 'identity_conflict'
      WHEN p.recorded_at < c.first_map_at THEN 'before_first_map'
      ELSE 'late'
    END AS status
  FROM bo5_finalist_observations p
  FULL JOIN clock_receipts c USING (match_id)
)
SELECT compared.*,
  status='before_first_map' AS eligible,
  CASE WHEN status IN ('before_first_map','late')
    THEN (extract(epoch FROM first_map_at-pair_recorded_at)*1000000)::bigint
  END AS margin_us
FROM compared;
