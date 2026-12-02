CREATE TABLE bo3_readiness_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schedule_observation_id bigint REFERENCES upcoming_source_observations(id),
  page_observation_id bigint REFERENCES upcoming_page_observations(id),
  provider_match_id bigint NOT NULL CHECK (provider_match_id > 0),
  provider_tournament_id bigint NOT NULL CHECK (provider_tournament_id > 0),
  provider_edition_id bigint CHECK (provider_edition_id > 0),
  observed_at timestamptz NOT NULL,
  scheduled_at timestamptz,
  opponents jsonb NOT NULL CHECK (jsonb_typeof(opponents) = 'array' AND jsonb_array_length(opponents) <= 2),
  CHECK (num_nonnulls(schedule_observation_id,page_observation_id) = 1),
  UNIQUE NULLS NOT DISTINCT (schedule_observation_id,page_observation_id,provider_match_id)
);

CREATE INDEX bo3_readiness_by_edition
  ON bo3_readiness_observations(provider_edition_id,observed_at,id);

CREATE TRIGGER bo3_readiness_observations_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_readiness_observations
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();

-- Called in the same transaction that publishes a validated schedule page.
-- Use just the local data visible at that publication, retaining no player data in the observation.
CREATE FUNCTION record_bo3_readiness(p_schedule_id bigint, p_page_id bigint)
RETURNS void LANGUAGE sql AS $$
  WITH source AS (
    SELECT recorded_at, snapshot_text::jsonb AS snapshot
    FROM upcoming_source_observations WHERE id=p_schedule_id AND cache_key='schedule' AND xmin=pg_current_xact_id()::xid
    UNION ALL
    SELECT recorded_at, snapshot_text::jsonb FROM upcoming_page_observations
    WHERE id=p_page_id AND xmin=pg_current_xact_id()::xid
  ), matches_to_observe AS (
    SELECT DISTINCT ON (data.match->>'providerMatchId') recorded_at, data.match
    FROM source CROSS JOIN LATERAL jsonb_array_elements(snapshot->'data') WITH ORDINALITY AS data(match,position)
    WHERE data.match->>'status'='not_started' AND data.match->'seriesBestOf'='3'::jsonb
    ORDER BY data.match->>'providerMatchId', data.position
  )
  INSERT INTO bo3_readiness_observations(schedule_observation_id,page_observation_id,provider_match_id,
    provider_tournament_id,provider_edition_id,observed_at,scheduled_at,opponents)
  SELECT p_schedule_id,p_page_id,(m.match->>'providerMatchId')::bigint,
    (m.match#>>'{tournament,providerTournamentId}')::bigint,(m.match#>>'{eventSeries,providerEventSeriesId}')::bigint,
    m.recorded_at,(m.match->>'scheduledAt')::timestamptz,coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'providerTeamId', o.team_id,
        'rosterObservationId', r.id::text,
        'rosterAvailable', team.players IS NOT NULL AND jsonb_array_length(team.players)>0,
        'bindingId', b.id::text,
        'lineupReady', eligible.n=5,
        'playersWithHistory', CASE WHEN eligible.n=5 THEN eligible.history_n END
      ) ORDER BY o.position)
      FROM (
        SELECT e.item->>'providerTeamId' AS team_id,min(e.position) AS position
        FROM jsonb_array_elements(m.match->'opponents') WITH ORDINALITY AS e(item,position)
        GROUP BY e.item->>'providerTeamId'
      ) o
      LEFT JOIN LATERAL (
        SELECT id, snapshot_text
        FROM upcoming_source_observations
        WHERE cache_key='tournament:'||(m.match#>>'{tournament,providerTournamentId}')
          AND recorded_at<m.recorded_at
        ORDER BY recorded_at DESC,id DESC LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT entry->'players' AS players
        FROM jsonb_array_elements(r.snapshot_text::jsonb->'data') entry
        WHERE entry->>'providerTeamId'=o.team_id LIMIT 1
      ) team ON true
      LEFT JOIN LATERAL (
        SELECT b.id,b.binding
        FROM expected_roster_catalogue_bindings b JOIN app_users u ON u.id=b.owner_user_id
        WHERE u.is_active AND u.account_role='owner' AND b.provider_team_id=o.team_id::bigint AND b.recorded_at<m.recorded_at
        ORDER BY b.revision DESC LIMIT 1
      ) b ON true
      CROSS JOIN LATERAL (
        SELECT count(DISTINCT member->>'accountId') AS n, count(DISTINCT member->>'accountId') FILTER (WHERE EXISTS (
          SELECT FROM match_players mp JOIN matches h ON h.id=mp.match_id
          WHERE mp.player_id=p.id AND h.is_pro IS TRUE AND h.detail_status='complete'
            AND h.ingest_state<>'conflict' AND h.radiant_win IS NOT NULL AND h.duration_seconds>0
            AND greatest(h.started_at+make_interval(secs=>h.duration_seconds),h.created_at,h.updated_at,h.synced_at)<m.recorded_at
        )) AS history_n
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(b.binding->'players')='array'
          THEN b.binding->'players' ELSE '[]'::jsonb END) member
        JOIN players p ON p.opendota_account_id=(CASE WHEN member->>'accountId' ~ '^[1-9][0-9]{0,9}$'
          THEN (member->>'accountId')::bigint END)
        WHERE b.binding->'usable'='true'::jsonb AND jsonb_array_length(b.binding->'players')=5
          AND member->>'identityStatus'='verified' AND p.id::text=member->>'playerId'
          AND EXISTS (SELECT FROM jsonb_array_elements(team.players) roster_member
            WHERE roster_member->>'providerPlayerId'=member->>'providerPlayerId')
      ) eligible
    ),'[]'::jsonb)
  FROM matches_to_observe m
  ON CONFLICT (schedule_observation_id,page_observation_id,provider_match_id) DO NOTHING;
$$;
