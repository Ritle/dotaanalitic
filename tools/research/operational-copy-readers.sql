-- Run as the database owner after a verified bootstrap, via psql -v ON_ERROR_STOP=1.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'dota_operations_stage' THEN RAISE EXCEPTION 'wrong database'; END IF;
END $$;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT CONNECT ON DATABASE dota_operations_stage TO dota_registry_pc1, dota_registry_pc2;
GRANT USAGE ON SCHEMA public TO dota_registry_pc1, dota_registry_pc2;
GRANT SELECT (id,login,is_active,account_role,created_at,updated_at) ON public.app_users
  TO dota_registry_pc1, dota_registry_pc2;
GRANT SELECT ON public.teams, public.players, public.provider_team_catalogue,
  public.expected_roster_catalogue_bindings, public.provider_player_links,
  public.role_profile_bindings, public.owner_lineup_templates, public.automatic_lineup_roles,
  public.player_comparison_accounts, public.tournament_history_organizations,
  public.stage_history_organizations, public.upcoming_source_observations,
  public.upcoming_page_observations, public.bo3_readiness_observations
  TO dota_registry_pc1, dota_registry_pc2;
COMMIT;
