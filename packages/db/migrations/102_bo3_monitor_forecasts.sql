-- Private prospective monitoring across editions. Release studies keep their own ledger.
CREATE TABLE bo3_monitor_forecasts (
  provider_match_id bigint PRIMARY KEY CHECK (provider_match_id > 0),
  readiness_id bigint NOT NULL UNIQUE REFERENCES bo3_readiness_observations(id),
  captured_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (captured_at < deadline),
  snapshot_text text NOT NULL,
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 = encode(sha256(convert_to(snapshot_text,'UTF8')),'hex'))
);
CREATE INDEX bo3_readiness_by_match ON bo3_readiness_observations(provider_match_id, observed_at DESC, id DESC);
CREATE TRIGGER bo3_monitor_forecasts_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_monitor_forecasts
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
