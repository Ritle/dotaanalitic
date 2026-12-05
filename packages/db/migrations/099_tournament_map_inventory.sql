CREATE TABLE tournament_map_inventory (
  tournament_id bigint NOT NULL CHECK (tournament_id > 0),
  team_id bigint NOT NULL CHECK (team_id > 0),
  match_id bigint NOT NULL CHECK (match_id > 0),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (tournament_id, team_id, match_id, source_sha256)
);
