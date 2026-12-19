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
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deadlines','forecasts','cycles','alerts'] LOOP
    IF NOT EXISTS(SELECT FROM pg_trigger WHERE tgrelid=('bo3_watch.'||t)::regclass AND tgname='immutable') THEN
      EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_watch.%I
        FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable()',t);
    END IF;
  END LOOP;
END $$;
