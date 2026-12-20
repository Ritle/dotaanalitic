-- Additive extension for the dedicated descriptive archive only.
CREATE TABLE descriptive_valve_batches (
 sha256 text PRIMARY KEY CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),snapshot_text text NOT NULL
);
CREATE TABLE descriptive_valve_receipts (
 match_id bigint PRIMARY KEY REFERENCES matches(id),
 batch_sha256 text NOT NULL REFERENCES descriptive_valve_batches(sha256),
 provider text NOT NULL CHECK(provider='valve'),status text NOT NULL CHECK(status='accepted'),
 fetched_at timestamptz NOT NULL,payload_sha256 text NOT NULL CHECK(payload_sha256 ~ '^[0-9a-f]{64}$'),
 source_url text NOT NULL,raw_body text NOT NULL,
 known_at timestamptz CHECK(known_at IS NULL)
);
