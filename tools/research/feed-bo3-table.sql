CREATE TABLE IF NOT EXISTS schedule_feed.bo3_inputs (
  meeting_id bigint NOT NULL CHECK(meeting_id>0),team_low bigint NOT NULL CHECK(team_low>0),
  team_high bigint NOT NULL CHECK(team_high>team_low),PRIMARY KEY(meeting_id,team_low,team_high),
  page_id bigint NOT NULL REFERENCES schedule_feed.pages(id),revision bigint NOT NULL REFERENCES operations_sync.receipts(revision),
  cutoff timestamptz NOT NULL,scheduled_at timestamptz NOT NULL,prepared_at timestamptz NOT NULL,
  CHECK(cutoff<=prepared_at AND prepared_at<scheduled_at),
  body text NOT NULL CHECK(octet_length(body) BETWEEN 2 AND 2097152),
  sha256 text NOT NULL CHECK(sha256=encode(sha256(convert_to(body,'UTF8')),'hex')),
  CHECK(body::jsonb @> '{"format":"dl30-feed-bo3-input-v1","forecastIssued":false}'::jsonb)
);
CREATE OR REPLACE TRIGGER bo3_inputs_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON schedule_feed.bo3_inputs
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
