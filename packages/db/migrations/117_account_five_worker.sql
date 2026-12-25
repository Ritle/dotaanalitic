-- Owner decisions stay immutable; a worker records only the revision it inspected.
ALTER TABLE preparation_authority.worker_results ADD COLUMN account_five_revision integer CHECK(account_five_revision>0);
ALTER TABLE preparation_authority.worker_results DROP CONSTRAINT worker_results_check;
ALTER TABLE preparation_authority.worker_results ADD CONSTRAINT worker_result_basis CHECK(
 (status<>'ready' OR num_nonnulls(decision_revision,account_five_revision)=1)
 AND (decision_revision IS NULL OR status='ready')
 AND (account_five_revision IS NULL OR decision_revision IS NULL)
);

CREATE VIEW preparation_authority.current_history_demands WITH (security_barrier=true) AS
 SELECT d.stage,d.provider_team_id,d.accounts,d.requested_at
 FROM preparation_authority.history_demand d
 JOIN preparation_authority.stage_scope s USING(stage)
 JOIN preparation_authority.worker_results w USING(stage,provider_team_id)
 LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=d.provider_team_id
 LEFT JOIN LATERAL (SELECT revision,selection,recorded_at FROM preparation_authority.account_five_selections
   WHERE tournament_id=d.stage AND provider_team_id=d.provider_team_id ORDER BY revision DESC LIMIT 1) a ON true
 JOIN preparation_authority.worker_rosters r ON r.stage=w.stage AND r.id=w.receipt_id
 WHERE s.watch_until>now() AND s.failure IS NULL
 AND (w.status='ready' OR w.reasons=ARRAY['roles_missing']::text[])
 AND CASE WHEN a.revision IS NULL THEN w.account_five_revision IS NULL AND g.revision IS NOT DISTINCT FROM w.general_revision
 ELSE w.account_five_revision=a.revision AND a.recorded_at<=w.checked_at AND w.checked_at>=s.attempted_at
   -- Fresh when validated; keep a bounded subscription across the 15-minute history timer.
   AND r.fetched_at>w.checked_at-interval '5 minutes' AND r.recorded_at<=w.checked_at
   AND w.checked_at<=now() AND w.checked_at>now()-interval '30 minutes'
   AND r.id=(SELECT max(id) FROM preparation_authority.worker_rosters WHERE stage=d.stage)
   AND d.accounts=(SELECT jsonb_agg(p->>'accountId' ORDER BY p->>'accountId') FROM jsonb_array_elements(a.selection->'players') p)
   AND NOT EXISTS(SELECT 1 FROM (
     SELECT DISTINCT ON(provider_team_id) provider_team_id,selection FROM preparation_authority.account_five_selections
     WHERE tournament_id=d.stage ORDER BY provider_team_id,revision DESC
   ) other CROSS JOIN LATERAL jsonb_array_elements(other.selection->'players') p
   WHERE other.provider_team_id<>d.provider_team_id AND d.accounts ? (p->>'accountId'))
 END;
REVOKE ALL ON preparation_authority.current_history_demands FROM PUBLIC;

CREATE OR REPLACE VIEW preparation_authority.gap_requests WITH (security_barrier=true) AS
 SELECT d.accounts,bool_or(w.reasons=ARRAY['roles_missing']::text[]) AS needs_roles
 FROM preparation_authority.current_history_demands d
 JOIN preparation_authority.worker_results w USING(stage,provider_team_id)
 JOIN preparation_authority.history_coverage c USING(accounts)
 WHERE c.checked_at<=now() AND c.checked_at>now()-interval '30 minutes' AND c.usable_maps<3
 GROUP BY d.accounts;
