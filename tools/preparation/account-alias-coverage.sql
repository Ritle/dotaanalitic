-- Private input. The caller wraps account-coverage.sql as the scope CTE.
-- Audit only a verified one-to-one catalogue. A changed identity policy,
-- an unresolved proof or a legacy mapping requires a fresh review.
, verified AS (
 SELECT DISTINCT player_id,external_account_id FROM public.player_account_evidence
 WHERE provider='opendota' AND link_status='verified' AND length(btrim(evidence_ref))>0
   AND fetched_at<=now() AND (known_at IS NULL OR known_at<=now())
   AND (event_at IS NULL OR event_at<=now())
), names AS (
 SELECT p.id,p.nickname,p.opendota_account_id::text AS steam,
   lower(normalize(btrim(p.nickname),NFKC) COLLATE "und-x-icu") AS label,
   ARRAY(SELECT DISTINCT alias FROM public.player_alias_history a WHERE a.player_id=p.id
     AND observed_at<=now() AND (known_at IS NULL OR known_at<=now()) ORDER BY alias) AS aliases
 FROM public.players p JOIN verified v ON v.player_id=p.id AND v.external_account_id=p.opendota_account_id::text
), queries AS (
 SELECT DISTINCT lower(normalize(btrim(p->>'name'),NFKC) COLLATE "und-x-icu") q
 FROM scope CROSS JOIN LATERAL jsonb_array_elements(input->'rows') r
 CROSS JOIN LATERAL jsonb_array_elements(r->'players') p
 WHERE p->>'links'='0' AND length(btrim(p->>'name'))>0
), lookup AS (
 SELECT q,history,coalesce((
   SELECT jsonb_agg(jsonb_build_object('id',steam,'name',nickname,'aliases',visible) ORDER BY priority,id)
   FROM (
     SELECT n.id,steam,nickname,CASE WHEN history THEN aliases ELSE ARRAY[]::text[] END AS visible,
       min(CASE WHEN steam=q THEN 0 WHEN spelling=q THEN 1 WHEN spelling||'-'=q THEN 2 ELSE 3 END) priority
     FROM names n CROSS JOIN LATERAL (
       SELECT label spelling UNION ALL
       SELECT lower(normalize(btrim(alias),NFKC) COLLATE "und-x-icu") FROM unnest(n.aliases) alias WHERE history
     ) spellings
     WHERE steam=q OR position(q in spelling)>0 OR spelling||'-'=q
     GROUP BY n.id,steam,nickname,aliases
   ) candidates
 ),'[]') AS cards FROM queries CROSS JOIN (values(false),(true)) AS mode(history)
), reviewed AS (
 SELECT w.stage,w.provider_team_id,w.receipt_id,w.checked_at,r.fetched_at,r.digest,
   (w.general_revision IS NULL AND g.revision IS NULL AND s.next_at>now() AND r.recorded_at>=s.attempted_at
    AND r.recorded_at<=w.checked_at AND w.checked_at<=now() AND r.fetched_at<=w.checked_at
    AND r.fetched_at>w.checked_at-interval '5 minutes'
    AND r.id=(SELECT max(id) FROM preparation_authority.worker_rosters WHERE stage=w.stage)
    AND r.digest=encode(sha256(convert_to(r.body,'UTF8')),'hex')) AS consistent
 FROM preparation_authority.worker_results w
 JOIN preparation_authority.stage_scope s ON w.stage=s.stage AND s.failure IS NULL
   AND s.watch_until>now() AND w.checked_at>=s.attempted_at
 LEFT JOIN preparation_authority.worker_rosters r ON r.id=w.receipt_id AND r.stage=s.stage
 LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=w.provider_team_id
 WHERE w.status='review' AND 'account_link_missing'=ANY(w.reasons)
)
SELECT jsonb_build_object('scope',input,
 'readOnly',current_setting('transaction_read_only')='on',
 'ownerCount',(SELECT count(*) FROM public.app_users WHERE is_active AND account_role='owner'),
 'catalogueOk',NOT EXISTS(SELECT FROM public.player_external_accounts)
   AND NOT EXISTS(SELECT FROM public.player_account_evidence
     WHERE (provider='opendota' AND link_status='verified' AND length(btrim(evidence_ref))>0
      AND fetched_at<=now() AND (known_at IS NULL OR known_at<=now())
      AND (event_at IS NULL OR event_at<=now())) IS NOT TRUE)
   AND (SELECT count(*) FROM names)=(SELECT count(*) FROM public.players)
   AND (SELECT count(*) FROM names)=(SELECT count(*) FROM verified)
   AND (SELECT count(*) FROM names)=(SELECT count(DISTINCT steam) FROM names)
   AND NOT EXISTS(SELECT FROM names WHERE cardinality(aliases)>30 OR nickname IS NULL),
 'accounts',(SELECT count(*) FROM names),
 'aliasPairs',(SELECT sum(cardinality(aliases)) FROM names),
 'rawDifferences',(SELECT count(*) FROM names WHERE EXISTS(
     SELECT FROM unnest(aliases) a WHERE a<>nickname)),
 'differentNames',(SELECT count(*) FROM names WHERE EXISTS(
     SELECT FROM unnest(aliases) a WHERE lower(normalize(btrim(a),NFKC) COLLATE "und-x-icu")<>label)),
 'consistent',NOT EXISTS(SELECT FROM reviewed WHERE consistent IS NOT TRUE),
 'reviewed',(SELECT count(*) FROM reviewed),
 'entries',(SELECT count(*) FROM preparation_authority.worker_results w
   JOIN preparation_authority.stage_scope s ON w.stage=s.stage AND s.failure IS NULL
     AND s.watch_until>now() AND w.checked_at>=s.attempted_at),
 'stages',(SELECT count(*) FROM preparation_authority.stage_scope WHERE watch_until>now() AND failure IS NULL),
 'rostersPending',(SELECT count(*) FROM preparation_authority.stage_scope WHERE watch_until>now() AND failure='awaiting_rosters'),
 'lookup',coalesce((SELECT jsonb_agg(lookup) FROM lookup),'[]')
) FROM scope;
