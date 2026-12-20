-- Dedicated descriptive database only.
DO $$ BEGIN
 IF current_database()<>'dota_descriptive_history' THEN RAISE EXCEPTION 'wrong database'; END IF;
END $$;
GRANT SELECT ON descriptive_feed_exposures,descriptive_feed_allowed_maps,descriptive_feed_items,descriptive_feed_cycles
 TO "dota-descriptive",dota_registry_pc1,dota_registry_pc2;
GRANT INSERT ON matches,match_players,provider_ingest_receipts,descriptive_feed_exposures,
 descriptive_feed_allowed_maps,descriptive_feed_items,descriptive_feed_cycles TO "dota-descriptive";
GRANT UPDATE(ingest_state) ON matches TO "dota-descriptive";
GRANT USAGE ON SEQUENCE provider_ingest_receipts_id_seq,descriptive_feed_cycles_id_seq TO "dota-descriptive";
