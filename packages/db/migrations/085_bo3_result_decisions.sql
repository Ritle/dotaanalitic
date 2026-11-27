-- One owner can inspect the exact outcome of each distinct explicit check.
CREATE TABLE bo3_result_decisions (
  owner_user_id uuid NOT NULL,
  provider_match_id bigint NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  previous_revision integer GENERATED ALWAYS AS (nullif(revision - 1, 0)) STORED,
  attempt_revision integer NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  result jsonb NOT NULL CHECK ((jsonb_typeof(result) = 'object'
    AND result->>'state' IN ('invalid_receipt','unresolved','provider','verified')
    AND result ? 'receiptId') IS TRUE),
  PRIMARY KEY (owner_user_id, provider_match_id, revision),
  receipt_id bigint GENERATED ALWAYS AS ((result->>'receiptId')::bigint) STORED NOT NULL
    REFERENCES journal_provider_result_receipts(id),
  FOREIGN KEY (owner_user_id, provider_match_id, attempt_revision)
    REFERENCES series_journal_revisions(owner_user_id, provider_match_id, revision),
  FOREIGN KEY (owner_user_id, provider_match_id, previous_revision)
    REFERENCES bo3_result_decisions(owner_user_id, provider_match_id, revision)
);
CREATE TRIGGER bo3_result_decisions_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_result_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
