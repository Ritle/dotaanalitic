-- One consistent snapshot. Last worker pass and discovery coverage only.
-- No account data, match outcomes, model eligibility or claims about PC availability.
WITH stages AS (
  SELECT s.stage,s.failure,s.attempted_at,max(r.id) AS receipt_id,count(r.id) AS receipts
  FROM preparation_authority.stage_scope s
  LEFT JOIN preparation_authority.worker_rosters r USING(stage)
  WHERE s.watch_until>now()
  GROUP BY s.stage,s.failure,s.attempted_at
), checks AS (
  SELECT w.stage,w.provider_team_id,w.status,
    g.revision IS DISTINCT FROM w.general_revision AS changed,
    d.revision IS NOT NULL AND g.revision IS NOT DISTINCT FROM w.general_revision AS verified,
    d.recorded_at<r.fetched_at AS reused,
    d.revision=1 AS original,
    g.lineup=(SELECT jsonb_agg(jsonb_build_object('providerPlayerId',p->>'providerPlayerId',
      'accountId',p->>'accountId','role',p->'rolePos') ORDER BY (p->>'rolePos')::int)
      FROM jsonb_array_elements(d.selection->'players') p) AS same_roles
  FROM stages s
  JOIN preparation_authority.worker_rosters r ON r.id=s.receipt_id
  JOIN preparation_authority.worker_results w ON w.stage=s.stage AND w.receipt_id=r.id
  LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=w.provider_team_id
  LEFT JOIN preparation_authority.heads h ON h.tournament_id=w.stage AND h.provider_team_id=w.provider_team_id
    AND h.owner_id=(SELECT id FROM public.app_users WHERE account_role='owner' AND is_active)
  LEFT JOIN preparation_authority.decisions d ON d.owner_id=h.owner_id AND d.tournament_id=h.tournament_id
    AND d.provider_team_id=h.provider_team_id AND d.revision=h.revision AND d.revision=w.decision_revision
    AND d.origin='automatic' AND w.status='ready'
  WHERE s.failure IS NULL AND w.checked_at>=s.attempted_at AND r.recorded_at>=s.attempted_at
), pages AS (
  SELECT 1 AS page,id,fetched_at,snapshot_text AS body,snapshot_sha256 AS digest
  FROM schedule_feed.pages WHERE fetched_at BETWEEN now()-interval '4 hours' AND now()
  UNION ALL
  SELECT page,id,fetched_at,body,digest FROM preparation_authority.extra_pages
  WHERE fetched_at BETWEEN now()-interval '4 hours' AND now()
), ranked AS (
  SELECT page,fetched_at,row_number() OVER (PARTITION BY page ORDER BY fetched_at DESC,id DESC) AS position,
    CASE WHEN encode(sha256(convert_to(body,'UTF8')),'hex')=digest THEN body::jsonb->'data' END AS items
  FROM pages
), latest AS (
  -- A short or missing page ends the observed prefix, even if an old tail still exists.
  SELECT * FROM ranked r WHERE position=1 AND items IS NOT NULL AND
    page=1+(SELECT count(*) FROM ranked p WHERE p.position=1 AND p.page<r.page AND jsonb_array_length(p.items)=20)
), observations AS (
  SELECT page,fetched_at,position,m->>'providerMatchId' AS meeting,
    m#>>'{tournament,providerTournamentId}' AS stage,m->>'status' AS status,
    (m->>'scheduledAt')::timestamptz AS starts,
    m#>>'{opponents,0,providerTeamId}' AS a,m#>>'{opponents,1,providerTeamId}' AS b,
    jsonb_array_length(m->'opponents') AS members
  FROM ranked CROSS JOIN LATERAL jsonb_array_elements(items) m
), meetings AS (
  -- A meeting can move across pages. Choose its latest observation before filtering.
  SELECT DISTINCT ON (meeting) o.* FROM observations o JOIN latest USING(page,position)
  ORDER BY meeting,o.fetched_at DESC,page
), upcoming AS (
  SELECT m.*,
    members=2 AND a IS NOT NULL AND b IS NOT NULL AND a<>b AS paired,
    EXISTS(SELECT FROM observations old WHERE old.meeting=m.meeting AND old.stage=m.stage
      AND old.fetched_at<m.fetched_at AND old.status='not_started' AND old.members<2) AS was_incomplete,
    (SELECT count(*) FROM checks c WHERE c.verified AND c.stage::text=m.stage
      AND c.provider_team_id::text IN (m.a,m.b)) AS ready
  FROM meetings m WHERE status='not_started' AND starts>now()
)
SELECT jsonb_build_object(
  'format','preparation-acceptance-v1','at',now(),
  'stages',(SELECT count(*) FROM stages),
  'awaitingRosters',(SELECT count(*) FROM stages WHERE failure='awaiting_rosters'),
  'receipts',(SELECT coalesce(sum(receipts),0) FROM stages),
  'checked',(SELECT count(*) FROM checks),
  'ready',(SELECT count(*) FROM checks WHERE verified),
  'uniqueTeamsReady',(SELECT count(DISTINCT provider_team_id) FROM checks WHERE verified),
  'generalRolesMatch',(SELECT count(*) FROM checks WHERE verified AND same_roles),
  'recheckedFirstRevision',(SELECT count(*) FROM checks WHERE verified AND reused AND original),
  'review',(SELECT count(*) FROM checks WHERE NOT changed AND status='review'),
  'changed',(SELECT count(*) FROM checks WHERE changed),
  'generalEditRevisions',(SELECT count(*) FROM preparation_authority.general_lineups WHERE action<>'import'),
  'pages',(SELECT count(*) FROM latest),
  'oldestPage',(SELECT min(fetched_at) FROM latest),
  'newestPage',(SELECT max(fetched_at) FROM latest),
  'upcoming',count(*),'paired',count(*) FILTER(WHERE paired),
  'oneReady',count(*) FILTER(WHERE paired AND ready=1),
  'bothReady',count(*) FILTER(WHERE paired AND ready=2),
  'pairsCompleted',count(*) FILTER(WHERE paired AND was_incomplete),
  'completedStages',coalesce(jsonb_agg(DISTINCT stage) FILTER(WHERE paired AND was_incomplete),'[]'),
  'readyMeetings',coalesce(jsonb_agg(meeting ORDER BY starts,meeting) FILTER(WHERE paired AND ready=2),'[]')
) AS report FROM upcoming;
