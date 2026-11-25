-- Owner-reviewed organization for current tournament history lookups.
CREATE TABLE tournament_history_organizations (
 owner_user_id uuid NOT NULL REFERENCES app_users(id),
 panda_team_id bigint NOT NULL CHECK (panda_team_id > 0),
 opendota_team_id bigint NOT NULL REFERENCES teams(opendota_team_id),
 tournament_id bigint NOT NULL CHECK (tournament_id > 0),
 roster_sha256 text NOT NULL CHECK (roster_sha256 ~ '^[0-9a-f]{64}$'),
 match_ids bigint[] NOT NULL CHECK (cardinality(match_ids) BETWEEN 2 AND 10),
 confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (owner_user_id,panda_team_id)
);
