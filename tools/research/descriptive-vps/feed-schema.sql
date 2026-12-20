-- Additive extension in the dedicated descriptive database, never app migrations.
CREATE TABLE descriptive_feed_exposures (
 sha256 text PRIMARY KEY CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),map_count integer NOT NULL CHECK(map_count>=0)
);
CREATE TABLE descriptive_feed_allowed_maps (
 match_id bigint PRIMARY KEY CHECK(match_id>0),exposure_sha256 text NOT NULL REFERENCES descriptive_feed_exposures(sha256)
);
CREATE TABLE descriptive_feed_items (
 pointer_sha256 text NOT NULL CHECK(pointer_sha256 ~ '^[0-9a-f]{64}$'),
 policy_sha256 text NOT NULL CHECK(policy_sha256 ~ '^[0-9a-f]{64}$'),
 match_id bigint NOT NULL CHECK(match_id>0),artifact_sha256 text NOT NULL CHECK(artifact_sha256 ~ '^[0-9a-f]{64}$'),
 status text NOT NULL CHECK(status IN ('imported','existing','conflict','rejected','unclassified')),
 reason text NOT NULL,checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(pointer_sha256,policy_sha256)
);
CREATE TABLE descriptive_feed_cycles (
 id bigserial PRIMARY KEY,checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 summary jsonb NOT NULL
);
