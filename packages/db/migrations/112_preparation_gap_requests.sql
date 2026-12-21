-- Only currently verified subscriptions with insufficient same-five evidence.
CREATE VIEW preparation_authority.gap_requests WITH (security_barrier=true) AS
 SELECT d.accounts,bool_or(w.reasons=ARRAY['roles_missing']::text[]) AS needs_roles
 FROM preparation_authority.history_demand d
 JOIN preparation_authority.stage_scope s USING(stage)
 JOIN preparation_authority.worker_results w USING(stage,provider_team_id)
 JOIN preparation_authority.history_coverage c USING(accounts)
 LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=d.provider_team_id
 WHERE s.watch_until>now() AND s.failure IS NULL AND g.revision IS NOT DISTINCT FROM w.general_revision
   AND c.checked_at<=now() AND c.checked_at>now()-interval '30 minutes' AND c.usable_maps<3
   AND (w.status='ready' OR w.reasons=ARRAY['roles_missing']::text[])
 GROUP BY d.accounts;
REVOKE ALL ON preparation_authority.gap_requests FROM PUBLIC;
