CREATE SCHEMA IF NOT EXISTS schedule_feed;
CREATE TABLE IF NOT EXISTS schedule_feed.pages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fetched_at timestamptz NOT NULL UNIQUE,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot_text text NOT NULL CHECK(octet_length(snapshot_text)<=2097152),
  snapshot_sha256 text NOT NULL CHECK(snapshot_sha256=encode(sha256(convert_to(snapshot_text,'UTF8')),'hex')),
  CHECK(fetched_at=(snapshot_text::jsonb->'source'->>'fetchedAt')::timestamptz)
);
CREATE TABLE IF NOT EXISTS schedule_feed.poll (
  singleton boolean PRIMARY KEY CHECK(singleton), next_attempt_at timestamptz NOT NULL DEFAULT '-infinity'
);
INSERT INTO schedule_feed.poll(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE OR REPLACE VIEW schedule_feed.pair_observations AS
SELECT p.id AS page_id,p.fetched_at,p.recorded_at,m->>'providerMatchId' AS meeting_id,
  m->'tournament'->>'providerTournamentId' AS tournament_id,
  m->'eventSeries'->>'providerEventSeriesId' AS edition_id,
  (m->>'seriesBestOf')::integer AS best_of,(m->>'scheduledAt')::timestamptz AS scheduled_at,
  m->'opponents'->0->>'providerTeamId' AS first_team_id,m->'opponents'->1->>'providerTeamId' AS second_team_id
FROM schedule_feed.pages p CROSS JOIN LATERAL jsonb_array_elements(p.snapshot_text::jsonb->'data') m
WHERE m->>'status'='not_started' AND p.fetched_at<=p.recorded_at
  AND p.recorded_at<p.fetched_at+interval '5 minutes' AND p.recorded_at<(m->>'scheduledAt')::timestamptz
  AND jsonb_array_length(m->'opponents')=2 AND m->'opponents'->0->>'providerTeamId'<>m->'opponents'->1->>'providerTeamId';
