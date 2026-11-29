CREATE TABLE bo5_final_clock_checks (
  match_id bigint PRIMARY KEY,
  lease uuid NOT NULL,
  next_check_at timestamptz NOT NULL,
  last_status text
);

CREATE TABLE bo5_final_clocks (
  match_id bigint PRIMARY KEY REFERENCES bo5_final_clock_checks,
  edition_id bigint NOT NULL,
  first_map_id bigint NOT NULL UNIQUE,
  first_map_at timestamptz NOT NULL,
  native_series_id bigint NOT NULL UNIQUE,
  scope_text text NOT NULL CHECK (scope_text IS JSON OBJECT),
  scope_sha text NOT NULL CHECK (scope_sha=encode(sha256(convert_to(scope_text,'UTF8')),'hex')),
  evidence_text text NOT NULL CHECK (evidence_text IS JSON OBJECT),
  evidence_sha text NOT NULL CHECK (evidence_sha=encode(sha256(convert_to(evidence_text,'UTF8')),'hex')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (first_map_at<recorded_at)
);

CREATE TRIGGER bo5_final_clocks_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo5_final_clocks
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
