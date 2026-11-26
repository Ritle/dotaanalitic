-- Pre-series attempts. An issued BO3 probability requires a later, independently
-- validated BO3 activation and commit witness. Readiness checks never create rows.
CREATE TABLE series_journal_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES app_users(id),
  provider_match_id bigint NOT NULL CHECK (provider_match_id > 0),
  revision integer NOT NULL CHECK (revision > 0),
  snapshot_text text NOT NULL CHECK (octet_length(snapshot_text) <= 16384),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 = encode(sha256(convert_to(snapshot_text,'UTF8')),'hex')),
  UNIQUE (owner_user_id, provider_match_id, revision),
  CHECK ((snapshot_text::jsonb @> '{"targetUnit":"series","provider":"pandascore","bestOf":3,"status":"unavailable","modelVersion":null,"teamAWinProbability":null,"teamBWinProbability":null}'
    AND snapshot_text::jsonb->>'providerMatchId' = provider_match_id::text) IS TRUE)
);
CREATE INDEX series_journal_owner_order ON series_journal_revisions(owner_user_id,id DESC);
CREATE TABLE series_journal_requests (
  owner_user_id uuid NOT NULL,
  request_id uuid NOT NULL,
  provider_match_id bigint NOT NULL,
  revision integer NOT NULL,
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  PRIMARY KEY (owner_user_id,request_id),
  FOREIGN KEY (owner_user_id,provider_match_id,revision)
    REFERENCES series_journal_revisions(owner_user_id,provider_match_id,revision)
);
CREATE TRIGGER series_journal_revision_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON series_journal_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER series_journal_request_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON series_journal_requests
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
