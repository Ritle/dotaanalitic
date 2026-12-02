CREATE TABLE player_comparison_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  primary_id bigint NOT NULL REFERENCES players(id),
  additional_id bigint NOT NULL REFERENCES players(id),
  owner_id uuid NOT NULL REFERENCES app_users(id),
  source_url text NOT NULL CHECK (source_url LIKE 'https://%' AND length(source_url) <= 512),
  confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz CHECK (revoked_at >= confirmed_at),
  CHECK (primary_id <> additional_id)
);
CREATE UNIQUE INDEX player_comparison_active_additional ON player_comparison_accounts(additional_id) WHERE revoked_at IS NULL;
CREATE INDEX player_comparison_primary ON player_comparison_accounts(primary_id);
