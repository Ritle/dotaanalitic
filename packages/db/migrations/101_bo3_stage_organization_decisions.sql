-- Each side pins one owner decision. Stage decisions are valid only for their exact scope.
ALTER TABLE stage_history_organizations ADD UNIQUE
  (decision_id, owner_user_id, tournament_id, panda_team_id, league_id);

ALTER TABLE bo3_pair_reviews
  ALTER COLUMN low_org_decision DROP NOT NULL,
  ALTER COLUMN high_org_decision DROP NOT NULL,
  ADD COLUMN low_stage_decision uuid,
  ADD COLUMN high_stage_decision uuid,
  ADD CHECK (num_nonnulls(low_org_decision, low_stage_decision) = 1),
  ADD CHECK (num_nonnulls(high_org_decision, high_stage_decision) = 1),
  ADD FOREIGN KEY (low_stage_decision, owner_user_id, tournament_id, panda_team_low, opendota_league_id)
    REFERENCES stage_history_organizations(decision_id, owner_user_id, tournament_id, panda_team_id, league_id),
  ADD FOREIGN KEY (high_stage_decision, owner_user_id, tournament_id, panda_team_high, opendota_league_id)
    REFERENCES stage_history_organizations(decision_id, owner_user_id, tournament_id, panda_team_id, league_id);

-- A stage decision from another stage is irrelevant. An active decision inside
-- this stage for another native league, or two different native IDs, is a conflict.
CREATE FUNCTION bo3_team_decisions(owner_id uuid, stage_id bigint, panda_id bigint, native_league bigint)
RETURNS TABLE (global_decision uuid, global_confirmed_at timestamptz, stage_decision uuid,
               stage_confirmed_at timestamptz, native_id bigint, conflict boolean)
LANGUAGE sql STABLE AS $$
  SELECT g.decision_id, g.confirmed_at, s.decision_id, s.confirmed_at,
         coalesce(s.opendota_team_id, g.opendota_team_id),
         coalesce(s.league_id <> native_league, false) OR
         coalesce(s.opendota_team_id <> g.opendota_team_id, false)
  FROM (SELECT * FROM tournament_history_organizations WHERE owner_user_id = owner_id
        AND panda_team_id = panda_id AND revoked_at IS NULL AND confirmed_at <= now()) g
  FULL JOIN (SELECT * FROM stage_history_organizations WHERE owner_user_id = owner_id
             AND tournament_id = stage_id AND panda_team_id = panda_id
             AND revoked_at IS NULL AND confirmed_at <= now()) s ON true
$$;
