-- Private input for the coverage audit. Keep this result out of Git and logs.
-- Use the same binding priority as PreparationPreview and PlayerCatalogueRepository.link.
WITH owner AS (
  SELECT id FROM public.app_users WHERE is_active AND account_role='owner'
), legacy AS (
  SELECT DISTINCT ON (provider_team_id) binding FROM public.expected_roster_catalogue_bindings
  WHERE owner_user_id=(SELECT id FROM owner) ORDER BY provider_team_id,revision DESC
), direct AS (
  SELECT DISTINCT ON (external_player_id) external_player_id::text AS id,account_id,player_id::text AS player_id
  FROM public.provider_player_links pl WHERE owner_user_id=(SELECT id FROM owner)
  ORDER BY external_player_id,pl.id DESC
), links AS (
  SELECT * FROM direct
  UNION
  SELECT p->>'providerPlayerId',p->>'accountId',p->>'playerId'
  FROM legacy CROSS JOIN LATERAL jsonb_array_elements(binding->'players') p
  WHERE NOT EXISTS (SELECT FROM direct WHERE id=p->>'providerPlayerId')
), targets AS (
  SELECT w.stage,w.provider_team_id,r.fetched_at,r.digest,t->'players' AS actual,t->>'name' AS team_name,
    r.body::jsonb->'data' AS entrants,
    coalesce(l.binding->'players',t->'players') AS chosen
  FROM preparation_authority.worker_results w
  JOIN preparation_authority.stage_scope s ON w.stage=s.stage AND s.failure IS NULL
    AND s.watch_until>now() AND w.checked_at>=s.attempted_at
  JOIN preparation_authority.worker_rosters r ON r.id=w.receipt_id AND r.stage=s.stage
    AND r.recorded_at>=s.attempted_at AND r.recorded_at<=w.checked_at AND w.checked_at<=now()
  CROSS JOIN LATERAL jsonb_array_elements(r.body::jsonb->'data') t
  LEFT JOIN LATERAL (
    SELECT binding FROM public.expected_roster_catalogue_bindings
    WHERE owner_user_id=(SELECT id FROM owner) AND provider_team_id=w.provider_team_id AND
      (binding#>>'{source,tournamentId}'=w.stage::text OR binding#>>'{source,tournamentId}' IS NULL)
    ORDER BY (binding#>>'{source,tournamentId}' IS NOT NULL) DESC,revision DESC LIMIT 1
  ) l ON TRUE
  WHERE t->>'providerTeamId'=w.provider_team_id::text AND w.status='review'
    AND 'account_link_missing'=ANY(w.reasons)
), rosters AS (
SELECT jsonb_build_object('stage',stage::text,'team',provider_team_id::text,
  'teamName',team_name,'rosterSize',jsonb_array_length(actual),
  'fetchedAt',fetched_at,'sha256',digest,'players',(
    SELECT jsonb_agg(jsonb_build_object(
      'id',p->>'providerPlayerId','name',q->>'name',
      'overlap',EXISTS(SELECT FROM jsonb_array_elements(entrants) other
        CROSS JOIN LATERAL jsonb_array_elements(other->'players') member
        WHERE other->>'providerTeamId'<>provider_team_id::text
          AND member->>'providerPlayerId'=p->>'providerPlayerId'),
      'links',(SELECT count(*) FROM links WHERE id=p->>'providerPlayerId'),
      'account',(SELECT min(account_id) FROM links WHERE id=p->>'providerPlayerId' HAVING count(*)=1)
    ) ORDER BY p->>'providerPlayerId')
    FROM jsonb_array_elements(chosen) p
    JOIN LATERAL jsonb_array_elements(actual) q ON q->>'providerPlayerId'=p->>'providerPlayerId'
  )) AS roster
FROM targets
)
SELECT jsonb_build_object(
  'capturedAt',now(),
  'rows',coalesce((SELECT jsonb_agg(roster ORDER BY roster->>'stage',roster->>'team') FROM rosters),'[]'),
  'reserved',coalesce((SELECT jsonb_agg(DISTINCT account_id ORDER BY account_id) FROM links),'[]')
);
