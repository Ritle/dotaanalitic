-- Additive, private collection area. Never included in the public history reader grants.
CREATE SCHEMA history_intake;
REVOKE ALL ON SCHEMA history_intake FROM PUBLIC;
CREATE TABLE history_intake.maps (
 match_id bigint PRIMARY KEY CHECK(match_id>0),
 envelope_text text NOT NULL CHECK(octet_length(envelope_text)<=262144),
 payload_sha256 text NOT NULL CHECK(payload_sha256 ~ '^[0-9a-f]{64}$'),
 catalogue jsonb NOT NULL CHECK(jsonb_typeof(catalogue)='object'),
 evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object'),
 fetched_at timestamptz NOT NULL,
 collected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 known_at timestamptz CHECK(known_at IS NULL),
 CHECK(fetched_at<=collected_at)
);
CREATE TABLE history_intake.attempts (
 match_id bigint PRIMARY KEY CHECK(match_id>0),
 status text NOT NULL CHECK(status IN ('invalid','deferred','release_invalid')),
 checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 retry_at timestamptz NOT NULL
);
REVOKE ALL ON ALL TABLES IN SCHEMA history_intake FROM PUBLIC;
