CREATE TABLE stage_history_organizations (
 decision_id uuid PRIMARY KEY,
 owner_user_id uuid NOT NULL REFERENCES app_users(id),
 tournament_id bigint NOT NULL CHECK (tournament_id > 0),
 panda_team_id bigint NOT NULL CHECK (panda_team_id > 0),
 opendota_team_id bigint NOT NULL REFERENCES teams(opendota_team_id),
 league_id bigint NOT NULL CHECK (league_id > 0),
 match_ids bigint[] NOT NULL CHECK (cardinality(match_ids) BETWEEN 1 AND 10),
 evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
 reviewed_at timestamptz NOT NULL,
 roster_sha256 text NOT NULL CHECK (roster_sha256 ~ '^[0-9a-f]{64}$'),
 confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (confirmed_at >= reviewed_at),
 revoked_at timestamptz CHECK (revoked_at >= confirmed_at)
);
CREATE UNIQUE INDEX stage_history_active ON stage_history_organizations(owner_user_id,tournament_id,panda_team_id)
 WHERE revoked_at IS NULL;
