-- Manual selection uses a verified profile and retains earlier revoked decisions.
ALTER TABLE tournament_history_organizations
 DROP CONSTRAINT tournament_history_organizations_pkey,
 DROP CONSTRAINT tournament_history_organizations_match_ids_check,
 ADD COLUMN profile_sha256 text CHECK (profile_sha256 ~ '^[0-9a-f]{64}$'),
 ADD COLUMN profile_fetched_at timestamptz,
 ADD CONSTRAINT tournament_history_evidence CHECK (
  (profile_sha256 IS NULL AND profile_fetched_at IS NULL AND cardinality(match_ids) BETWEEN 2 AND 10)
  OR (profile_sha256 IS NOT NULL AND profile_fetched_at IS NOT NULL AND cardinality(match_ids) = 0)
 );
CREATE INDEX tournament_history_organizations_revoked_team
 ON tournament_history_organizations (owner_user_id,panda_team_id,opendota_team_id) WHERE revoked_at IS NOT NULL;
