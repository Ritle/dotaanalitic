CREATE TABLE IF NOT EXISTS schedule_feed.bo3_research_scores (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  meeting_id bigint NOT NULL,team_low bigint NOT NULL,team_high bigint NOT NULL,
  FOREIGN KEY(meeting_id,team_low,team_high) REFERENCES schedule_feed.bo3_inputs(meeting_id,team_low,team_high),
  candidate_id text NOT NULL,spec_sha256 text NOT NULL CHECK(spec_sha256 ~ '^[0-9a-f]{64}$'),
  UNIQUE(meeting_id,team_low,team_high,candidate_id,spec_sha256),
  scoring_page_id bigint NOT NULL REFERENCES schedule_feed.pages(id),
  written_at timestamptz NOT NULL,start_deadline timestamptz NOT NULL CHECK(written_at<start_deadline),
  body text NOT NULL CHECK(octet_length(body) BETWEEN 2 AND 32768),
  sha256 text NOT NULL CHECK(sha256=encode(sha256(convert_to(body,'UTF8')),'hex')),
  CHECK(body::jsonb @> '{"format":"dl30-research-bo3-score-v1","deployable":false,"independentEvaluation":false}'::jsonb)
);
CREATE TABLE IF NOT EXISTS schedule_feed.bo3_score_witnesses (
  score_id bigint PRIMARY KEY REFERENCES schedule_feed.bo3_research_scores(id),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE TRIGGER research_scores_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON schedule_feed.bo3_research_scores
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
CREATE OR REPLACE TRIGGER score_witnesses_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON schedule_feed.bo3_score_witnesses
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
