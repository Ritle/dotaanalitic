-- Publish only the latest source per key. Never expose the archive, decisions or account links.
CREATE VIEW preparation_authority.current_snapshots WITH (security_barrier=true) AS
 SELECT 'page:'||p.page AS cache_key,p.fetched_at,p.recorded_at,p.body,p.digest
 FROM (
   SELECT DISTINCT ON (page) page,fetched_at,recorded_at,body,digest
   FROM preparation_authority.extra_pages
   WHERE fetched_at>statement_timestamp()-interval '5 minutes'
   ORDER BY page,fetched_at DESC
 ) p
 WHERE p.recorded_at<=statement_timestamp()
 UNION ALL
 SELECT 'tournament:'||s.stage,r.fetched_at,r.recorded_at,r.body,r.digest
 FROM preparation_authority.stage_scope s
 CROSS JOIN LATERAL (
   SELECT fetched_at,recorded_at,body,digest FROM preparation_authority.worker_rosters
   WHERE stage=s.stage ORDER BY fetched_at DESC LIMIT 1
 ) r
 WHERE s.watch_until>statement_timestamp()
   AND (s.failure IS NULL OR s.failure='awaiting_rosters')
   AND r.recorded_at>=s.attempted_at AND r.recorded_at<=statement_timestamp()
   AND r.fetched_at>statement_timestamp()-interval '5 minutes';
REVOKE ALL ON preparation_authority.current_snapshots FROM PUBLIC;
