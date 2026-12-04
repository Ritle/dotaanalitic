\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dota_operations_stage' OR current_user<>'postgres' THEN RAISE EXCEPTION 'wrong target'; END IF;
END $$;
SET LOCAL ROLE dota_operations_loader;
\ir feed-bo3-results.sql
GRANT SELECT ON schedule_feed.bo3_research_scores,schedule_feed.bo3_score_witnesses,schedule_feed.bo3_result_revisions TO "dota-schedule";
GRANT INSERT(score_id,fetched_at,link_text,evidence_text,evidence_sha256) ON schedule_feed.bo3_result_revisions TO "dota-schedule";
GRANT SELECT ON schedule_feed.bo3_result_revisions TO dota_registry_pc1,dota_registry_pc2;
COMMIT;
