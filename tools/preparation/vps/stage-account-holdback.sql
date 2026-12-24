-- Private input. Pipe psql -X -qAt -v ON_ERROR_STOP=1 output directly into
-- stage-account-holdback.mjs. Never log the input or save the raw receipts.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout='30s';
WITH controls AS (
  SELECT w.stage::text AS stage,w.provider_team_id::text AS team,w.receipt_id::text AS receipt,
    w.checked_at,r.fetched_at,r.body AS roster,r.digest AS roster_digest,
    a.body,a.digest,a.league_id::text,a.checked,b.revision,b.binding->'players' AS players
  FROM preparation_authority.worker_results w
  JOIN preparation_authority.stage_scope s ON w.stage=s.stage AND s.failure IS NULL
    AND s.watch_until>now() AND w.checked_at>=s.attempted_at
  JOIN preparation_authority.worker_rosters r ON r.id=w.receipt_id AND r.stage=s.stage
    AND r.id=(SELECT max(id) FROM preparation_authority.worker_rosters WHERE stage=w.stage)
    AND r.recorded_at>=s.attempted_at AND r.recorded_at<=w.checked_at AND w.checked_at<=now()
    AND r.fetched_at<=w.checked_at AND r.fetched_at>w.checked_at-interval '5 minutes'
  JOIN tournament_maps.available a ON a.stage=w.stage::text AND NOT (a.body::jsonb?'grid')
    AND a.checked<=w.checked_at AND a.checked>w.checked_at-interval '6 hours'
  JOIN LATERAL (
    SELECT revision,binding FROM public.expected_roster_catalogue_bindings
    WHERE owner_user_id=(SELECT id FROM public.app_users WHERE is_active AND account_role='owner')
      AND provider_team_id=w.provider_team_id AND recorded_at<=w.checked_at
      AND (binding#>>'{source,tournamentId}'=w.stage::text OR binding#>>'{source,tournamentId}' IS NULL)
    ORDER BY (binding#>>'{source,tournamentId}' IS NOT NULL) DESC,revision DESC LIMIT 1
  ) b ON TRUE
  WHERE w.status='ready' AND EXISTS (
    SELECT FROM jsonb_array_elements(r.body::jsonb->'data') t
    WHERE t->>'providerTeamId'=w.provider_team_id::text AND jsonb_array_length(t->'players')=5
  )
)
SELECT json_build_object('observedAt',now(),'controls',
  coalesce(json_agg(controls ORDER BY stage,team),'[]')) FROM controls;
ROLLBACK;
