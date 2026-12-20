-- Additive extension, only in the dedicated descriptive database.
CREATE TABLE descriptive_opendota_batches (
 sha256 text PRIMARY KEY CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 map_count integer NOT NULL CHECK(map_count BETWEEN 1 AND 200),
 manifest_text text NOT NULL
);
