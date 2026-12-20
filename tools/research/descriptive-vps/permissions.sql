-- Execute as administrator in the dedicated descriptive database.
DO $$ BEGIN
 IF current_database()<>'dota_descriptive_history' THEN RAISE EXCEPTION 'wrong database'; END IF;
END $$;
REVOKE ALL ON DATABASE dota_descriptive_history FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE dota_descriptive_history TO dota_registry_pc1,dota_registry_pc2,"dota-descriptive";
GRANT USAGE ON SCHEMA public TO dota_registry_pc1,dota_registry_pc2,"dota-descriptive";
GRANT SELECT ON ALL TABLES IN SCHEMA public TO dota_registry_pc1,dota_registry_pc2,"dota-descriptive";
GRANT INSERT,UPDATE ON replay_patch_lookup,reviewed_map_patch,reviewed_server_patch,server_patch_archive_checks TO "dota-descriptive";
ALTER ROLE "dota-descriptive" IN DATABASE dota_descriptive_history SET statement_timeout='10s';
