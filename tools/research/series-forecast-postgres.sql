-- Install only in a disposable research database, outside the product migration chain.
DO $guard$
BEGIN
  IF current_database() !~ '^codex_ingest_[a-f0-9]{12}$' THEN
    RAISE EXCEPTION 'disposable rehearsal database required';
  END IF;
END $guard$;
CREATE SCHEMA bo3_rehearsal;
CREATE TABLE bo3_rehearsal.forecasts (
  match_id bigint PRIMARY KEY CHECK (match_id > 0),
  request_sha text NOT NULL,
  receipt_text text NOT NULL,
  receipt_sha text NOT NULL CHECK (receipt_sha = encode(sha256(convert_to(receipt_text,'UTF8')),'hex'))
);
CREATE TABLE bo3_rehearsal.commit_witnesses (
  match_id bigint PRIMARY KEY REFERENCES bo3_rehearsal.forecasts(match_id),
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE bo3_rehearsal.outcomes (
  match_id bigint PRIMARY KEY REFERENCES bo3_rehearsal.forecasts(match_id),
  result_receipt_id bigint NOT NULL UNIQUE REFERENCES journal_provider_result_receipts(id),
  outcome jsonb NOT NULL
);
CREATE TRIGGER forecast_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_rehearsal.forecasts
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER witness_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_rehearsal.commit_witnesses
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER outcome_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_rehearsal.outcomes
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();

CREATE TABLE bo3_rehearsal.revisions (
  match_id bigint NOT NULL CHECK (match_id > 0),
  revision integer NOT NULL CHECK (revision > 0),
  input_sha text NOT NULL,
  scope_sha text NOT NULL,
  receipt_text text NOT NULL,
  receipt_sha text NOT NULL CHECK (receipt_sha = encode(sha256(convert_to(receipt_text,'UTF8')),'hex')),
  PRIMARY KEY (match_id, revision)
);
CREATE TABLE bo3_rehearsal.revision_requests (
  request_id uuid PRIMARY KEY,
  command_sha text NOT NULL,
  match_id bigint NOT NULL,
  revision integer NOT NULL,
  FOREIGN KEY (match_id, revision) REFERENCES bo3_rehearsal.revisions
);
CREATE TABLE bo3_rehearsal.revision_witnesses (
  match_id bigint NOT NULL,
  revision integer NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  schedule_eligible boolean NOT NULL,
  PRIMARY KEY (match_id, revision),
  FOREIGN KEY (match_id, revision) REFERENCES bo3_rehearsal.revisions
);
CREATE TRIGGER revision_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_rehearsal.revisions
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER revision_request_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_rehearsal.revision_requests
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER revision_witness_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_rehearsal.revision_witnesses
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
