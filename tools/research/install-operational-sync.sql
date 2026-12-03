-- Run in the isolated copy as its owner after provisioning the dedicated sync login.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'dota_operations_stage' OR current_user <> 'dota_operations_loader'
    THEN RAISE EXCEPTION 'wrong operational target'; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS operations_sync;
CREATE TABLE IF NOT EXISTS operations_sync.receipts (
  revision bigint PRIMARY KEY CHECK(revision>0), recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  tables jsonb NOT NULL, changes jsonb NOT NULL
);
GRANT CONNECT ON DATABASE dota_operations_stage TO dota_operations_sync;
GRANT USAGE ON SCHEMA public,operations_sync TO dota_operations_sync;
GRANT USAGE ON SCHEMA operations_sync TO dota_registry_pc1,dota_registry_pc2;
GRANT SELECT ON operations_sync.receipts TO dota_operations_sync,dota_registry_pc1,dota_registry_pc2;
GRANT INSERT(revision,tables,changes) ON operations_sync.receipts TO dota_operations_sync;
GRANT SELECT(id,login,is_active,account_role,created_at,updated_at) ON public.app_users TO dota_operations_sync;
GRANT UPDATE(updated_at) ON public.app_users TO dota_operations_sync;
GRANT SELECT ON public.upcoming_source_observations,public.upcoming_page_observations,public.bo3_readiness_observations TO dota_operations_sync;
GRANT SELECT, INSERT ON public.teams,public.players,public.expected_roster_catalogue_bindings,
  public.provider_team_catalogue,public.provider_player_links,public.role_profile_bindings,
  public.owner_lineup_templates,public.automatic_lineup_roles,public.player_comparison_accounts,
  public.tournament_history_organizations,public.stage_history_organizations TO dota_operations_sync;
GRANT UPDATE(name,tag,updated_at,synced_at) ON public.teams TO dota_operations_sync;
GRANT UPDATE(nickname,updated_at,synced_at) ON public.players TO dota_operations_sync;
GRANT UPDATE(revoked_at) ON public.player_comparison_accounts,public.stage_history_organizations,
  public.tournament_history_organizations TO dota_operations_sync;

-- Replay the original timestamps and readiness without firing the derived-data triggers.
-- Trigger changes and inserts roll back together. The publisher has no ALTER or direct INSERT grant here.
CREATE OR REPLACE FUNCTION operations_sync.append_observations(relation_name text, entries jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE trigger_name text; inserted integer;
BEGIN
  trigger_name := CASE relation_name
    WHEN 'upcoming_source_observations' THEN 'bo5_schedule_first'
    WHEN 'upcoming_page_observations' THEN 'bo5_schedule_page'
    WHEN 'bo3_readiness_observations' THEN 'bo3_readiness_confirmed_accounts' END;
  IF trigger_name IS NULL OR entries IS NULL OR jsonb_typeof(entries)<>'array'
    OR jsonb_array_length(entries) NOT BETWEEN 1 AND 32 THEN RAISE EXCEPTION 'invalid observation batch'; END IF;
  EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER %I',relation_name,trigger_name);
  EXECUTE format('INSERT INTO public.%I OVERRIDING SYSTEM VALUE SELECT * FROM jsonb_populate_recordset(NULL::public.%I,$1)',relation_name,relation_name) USING entries;
  GET DIAGNOSTICS inserted=ROW_COUNT;
  EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER %I',relation_name,trigger_name);
  RETURN inserted;
END $$;
REVOKE ALL ON FUNCTION operations_sync.append_observations(text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operations_sync.append_observations(text,jsonb) TO dota_operations_sync;
COMMIT;
