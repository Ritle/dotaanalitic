-- Descriptive archive only. Legacy Valve jobs have no alternate origin.
CREATE TABLE descriptive_replay_origins (
 match_id bigint PRIMARY KEY REFERENCES replay_patch_lookup(match_id),
 host text NOT NULL CHECK(host='replay413.dota2.com.cn'),
 salt bigint NOT NULL CHECK(salt BETWEEN 1 AND 4294967295),
 packet_sha256 text NOT NULL REFERENCES descriptive_opendota_batches(sha256) DEFERRABLE INITIALLY DEFERRED,
 payload_sha256 text NOT NULL CHECK(payload_sha256 ~ '^[0-9a-f]{64}$'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
