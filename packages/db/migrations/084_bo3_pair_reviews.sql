-- One atomic owner-reviewed source inventory per stage and unordered PandaScore pair.
-- Members may name native series that have not been imported locally.
CREATE TABLE bo3_pair_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES app_users(id),
  panda_league_id bigint NOT NULL CHECK (panda_league_id > 0),
  edition_id bigint NOT NULL CHECK (edition_id > 0),
  tournament_id bigint NOT NULL CHECK (tournament_id > 0),
  panda_team_low bigint NOT NULL CHECK (panda_team_low > 0),
  panda_team_high bigint NOT NULL CHECK (panda_team_high > panda_team_low),
  low_org_decision uuid NOT NULL REFERENCES tournament_history_organizations(decision_id),
  high_org_decision uuid NOT NULL REFERENCES tournament_history_organizations(decision_id),
  opendota_league_id bigint NOT NULL CHECK (opendota_league_id > 0),
  revision integer NOT NULL CHECK (revision > 0),
  previous_revision integer GENERATED ALWAYS AS (nullif(revision - 1, 0)) STORED,
  covered_from timestamptz NOT NULL,
  covered_until timestamptz NOT NULL CHECK (covered_until > covered_from),
  complete boolean NOT NULL,
  members jsonb NOT NULL CHECK (jsonb_typeof(members) = 'array'),
  source_ref text NOT NULL CHECK (length(trim(source_ref)) > 0),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  fetched_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (recorded_at >= fetched_at),
  CHECK (NOT complete OR covered_until <= fetched_at),
  UNIQUE (owner_user_id, panda_league_id, edition_id, tournament_id, panda_team_low, panda_team_high, revision),
  FOREIGN KEY (owner_user_id, panda_league_id, edition_id, tournament_id, panda_team_low, panda_team_high, previous_revision)
    REFERENCES bo3_pair_reviews(owner_user_id, panda_league_id, edition_id, tournament_id, panda_team_low, panda_team_high, revision)
);
CREATE TRIGGER bo3_pair_reviews_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_pair_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
