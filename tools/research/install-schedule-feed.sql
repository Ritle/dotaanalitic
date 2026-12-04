\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dota_operations_stage' OR current_user<>'dota_operations_loader'
    OR current_setting('server_encoding')<>'UTF8' THEN RAISE EXCEPTION 'wrong schedule target'; END IF;
END $$;
\ir schedule-feed.sql
GRANT CONNECT ON DATABASE dota_operations_stage TO "dota-schedule";
GRANT USAGE ON SCHEMA public,schedule_feed TO "dota-schedule";
GRANT USAGE ON SCHEMA schedule_feed TO dota_operations_sync,dota_registry_pc1,dota_registry_pc2;
GRANT SELECT ON schedule_feed.pages TO "dota-schedule",dota_operations_sync,dota_registry_pc1,dota_registry_pc2;
GRANT SELECT ON schedule_feed.pair_observations TO "dota-schedule",dota_operations_sync,dota_registry_pc1,dota_registry_pc2;
GRANT INSERT(fetched_at,snapshot_text,snapshot_sha256) ON schedule_feed.pages TO "dota-schedule";
GRANT SELECT,UPDATE(next_attempt_at) ON schedule_feed.poll TO "dota-schedule";
GRANT SELECT,INSERT(singleton),UPDATE ON public.pandascore_request_quota TO "dota-schedule",dota_operations_sync;
COMMIT;
