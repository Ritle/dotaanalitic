CREATE TABLE reviewed_server_patch (
  server_version integer PRIMARY KEY CHECK (server_version > 0),
  patch_label text NOT NULL,
  evidence_ref text NOT NULL
);
INSERT INTO reviewed_server_patch VALUES
 (6997,'7.42a','SteamTracking/GameTracking-Dota2@779b862944daee39901a2a656867668eab44dc43'),
 (6999,'7.42a','SteamTracking/GameTracking-Dota2@894488b02beb5c67f694c1530befc4ff1722ed75');

CREATE TABLE replay_patch_lookup (
  match_id bigint PRIMARY KEY REFERENCES matches(id),
  cluster integer NOT NULL CHECK (cluster BETWEEN 1 AND 9999),
  salt bigint NOT NULL CHECK (salt BETWEEN 1 AND 4294967295),
  attempts integer NOT NULL DEFAULT 0,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  provider_blocked_until timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','retry','unavailable','header_read')),
  server_version integer,
  header_sha256 text CHECK (header_sha256 ~ '^[0-9a-f]{64}$'),
  fetched_at timestamptz,
  CHECK ((status='header_read')=(server_version IS NOT NULL AND header_sha256 IS NOT NULL AND fetched_at IS NOT NULL))
);
CREATE INDEX replay_patch_pending ON replay_patch_lookup(next_check_at)
 WHERE status IN ('pending','retry');
