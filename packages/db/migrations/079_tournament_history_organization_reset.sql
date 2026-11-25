-- Keep the evidence for revoked history associations and allow another source.
ALTER TABLE tournament_history_organizations
 ADD COLUMN decision_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 ADD COLUMN revoked_at timestamptz,
 DROP CONSTRAINT tournament_history_organizations_pkey,
 ADD PRIMARY KEY (owner_user_id,panda_team_id,opendota_team_id);

CREATE UNIQUE INDEX tournament_history_organizations_active_team
 ON tournament_history_organizations (owner_user_id,panda_team_id) WHERE revoked_at IS NULL;
