-- Separate monitoring ledger. No writes to application tables or release cohorts.
CREATE SCHEMA IF NOT EXISTS bo3_watch;
CREATE TABLE IF NOT EXISTS bo3_watch.deadlines (
  meeting bigint NOT NULL, deadline timestamptz NOT NULL,
  PRIMARY KEY(meeting,deadline)
);
CREATE TABLE IF NOT EXISTS bo3_watch.forecasts (
  meeting bigint PRIMARY KEY CHECK(meeting>0),
  page_id bigint NOT NULL REFERENCES schedule_feed.pages(id),
  captured_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK(captured_at<deadline),
  snapshot_text text NOT NULL,
  snapshot_sha256 text NOT NULL CHECK(snapshot_sha256=encode(sha256(convert_to(snapshot_text,'UTF8')),'hex')),
  CHECK(snapshot_text::jsonb->>'providerMatchId'=meeting::text),
  CHECK(snapshot_text::jsonb->>'format'='bo3-vps-monitor-v1')
);
CREATE TABLE IF NOT EXISTS bo3_watch.cycles (
  page_id bigint PRIMARY KEY REFERENCES schedule_feed.pages(id),
  completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  release_sha text NOT NULL CHECK(release_sha ~ '^[0-9a-f]{64}$'),
  slots jsonb NOT NULL CHECK(jsonb_typeof(slots)='array')
);
CREATE TABLE IF NOT EXISTS bo3_watch.alerts (
  recorded_at timestamptz PRIMARY KEY DEFAULT clock_timestamp(),
  code text NOT NULL,
  meetings jsonb NOT NULL CHECK(jsonb_typeof(meetings)='array')
);
-- Only the schedule reader can publish a stage roster. Preserve failed attempts for backoff.
CREATE TABLE IF NOT EXISTS bo3_watch.rosters (
  stage bigint NOT NULL CHECK(stage>0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  fetched_at timestamptz,
  body text,
  digest text,
  failure text,
  PRIMARY KEY(stage,recorded_at),
  CHECK ((failure IS NOT NULL AND fetched_at IS NULL AND body IS NULL AND digest IS NULL)
    OR (failure IS NULL AND body IS NOT NULL AND digest IS NOT NULL AND fetched_at IS NOT NULL
      AND digest=encode(sha256(convert_to(body,'UTF8')),'hex') AND octet_length(body)<=2097152
      AND fetched_at<=recorded_at AND fetched_at>recorded_at-interval '5 minutes'))
);
CREATE OR REPLACE VIEW bo3_watch.roster_requests AS
  SELECT (m#>>'{tournament,providerTournamentId}')::bigint AS stage,
    min((s->>'deadline')::timestamptz) AS deadline
  FROM (SELECT * FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) c
    JOIN schedule_feed.pages p ON p.id=c.page_id
    CROSS JOIN LATERAL jsonb_array_elements(c.slots) s
    CROSS JOIN LATERAL jsonb_array_elements(p.snapshot_text::jsonb->'data') m
  WHERE p.fetched_at>now()-interval '5 minutes'
    AND s->>'id'=m->>'providerMatchId' AND s->>'status'='awaiting_verified_lineups'
    AND (s->>'deadline')::timestamptz>now()
  GROUP BY 1;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deadlines','forecasts','cycles','alerts','rosters'] LOOP
    IF NOT EXISTS(SELECT FROM pg_trigger WHERE tgrelid=('bo3_watch.'||t)::regclass AND tgname='immutable') THEN
      EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_watch.%I
        FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable()',t);
    END IF;
  END LOOP;
END $$;
