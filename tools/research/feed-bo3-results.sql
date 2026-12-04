CREATE TABLE IF NOT EXISTS schedule_feed.bo3_result_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  score_id bigint NOT NULL REFERENCES schedule_feed.bo3_research_scores(id),
  fetched_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(recorded_at>=fetched_at),
  link_text text NOT NULL CHECK(link_text::jsonb->>'status' IN ('unresolved','verified_provider_result')),
  evidence_text text NOT NULL CHECK(octet_length(evidence_text) BETWEEN 2 AND 2097152),
  evidence_sha256 text NOT NULL CHECK(evidence_sha256=encode(sha256(convert_to(evidence_text,'UTF8')),'hex'))
);
CREATE INDEX IF NOT EXISTS bo3_result_history ON schedule_feed.bo3_result_revisions(score_id,id DESC);
CREATE OR REPLACE TRIGGER bo3_results_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON schedule_feed.bo3_result_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
