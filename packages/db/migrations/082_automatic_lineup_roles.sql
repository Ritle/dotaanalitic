-- Current inferred assignments for an exact five, with supporting pro-map evidence.
CREATE TABLE automatic_lineup_roles (
 id bigserial PRIMARY KEY,
 team_id bigint NOT NULL REFERENCES teams(id),
 binding_id bigint NOT NULL REFERENCES expected_roster_catalogue_bindings(id),
 player_ids bigint[] NOT NULL CHECK(cardinality(player_ids)=5),
 account_ids bigint[] NOT NULL CHECK(cardinality(account_ids)=5),
 lineup jsonb NOT NULL CHECK(jsonb_typeof(lineup)='array' AND jsonb_array_length(lineup)=5),
 evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='array' AND jsonb_array_length(evidence) BETWEEN 3 AND 20),
 policy_version text NOT NULL CHECK(policy_version='exact-five-pro-roles-v1'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL CHECK(expires_at>recorded_at)
);
CREATE INDEX automatic_lineup_roles_lookup ON automatic_lineup_roles(team_id,player_ids,recorded_at DESC,id DESC);
CREATE TRIGGER automatic_lineup_roles_immutable BEFORE UPDATE OR DELETE ON automatic_lineup_roles
 FOR EACH ROW EXECUTE FUNCTION reject_owner_lineup_template_change();
