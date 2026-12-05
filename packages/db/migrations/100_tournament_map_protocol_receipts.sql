CREATE TABLE tournament_map_protocol_receipts (
  match_id bigint PRIMARY KEY CHECK (match_id > 0),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
