-- One-off read-only replay of a pre-review cycle by an authorized server operator.
-- Supply page_id via psql -v page_id=... . No outcomes, snapshots or login details.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
WITH gaps AS (
  SELECT DISTINCT c.page_id::text AS page,p.fetched_at AS cutoff,
    m#>>'{tournament,providerTournamentId}' AS stage,t->>'team' AS team,o->>'name' AS name,t->'missing' AS missing
  FROM bo3_watch.cycles c JOIN schedule_feed.pages p ON p.id=c.page_id
    CROSS JOIN LATERAL jsonb_array_elements(c.slots) s
    CROSS JOIN LATERAL jsonb_array_elements(s->'lineups') t
    CROSS JOIN LATERAL jsonb_array_elements(p.snapshot_text::jsonb->'data') m
    CROSS JOIN LATERAL jsonb_array_elements(m->'opponents') o
  WHERE c.page_id=:'page_id' AND t->>'reason'='missing_links'
    AND m->>'providerMatchId'=s->>'id' AND o->>'providerTeamId'=t->>'team'
), rows AS (
  SELECT g.*,r.digest AS "rosterSha",
    (SELECT jsonb_agg(jsonb_build_object('id',player->>'providerPlayerId','name',player->>'name',
        'anchor',CASE WHEN NOT (g.missing ? (player->>'providerPlayerId')) AND l.recorded_at<g.cutoff
          AND p.created_at<g.cutoff AND l.account_id=p.opendota_account_id::text THEN l.account_id END,
        'blocked',g.missing ? (player->>'providerPlayerId') AND l.account_id IS NOT NULL) ORDER BY pos)
     FROM jsonb_array_elements(r.body::jsonb->'data') a
       CROSS JOIN LATERAL jsonb_array_elements(a->'players') WITH ORDINALITY AS member(player,pos)
       LEFT JOIN LATERAL (SELECT account_id,player_id,recorded_at FROM public.provider_player_links
         WHERE provider='pandascore' AND owner_user_id=(SELECT id FROM public.app_users WHERE is_active AND account_role='owner')
           AND external_player_id=(player->>'providerPlayerId')::bigint ORDER BY id DESC LIMIT 1) l ON true
       LEFT JOIN public.players p ON p.id=l.player_id
     WHERE a->>'providerTeamId'=g.team) AS review
  FROM gaps g LEFT JOIN LATERAL (
    SELECT * FROM bo3_watch.rosters WHERE stage=g.stage::bigint AND recorded_at<g.cutoff
    ORDER BY recorded_at DESC LIMIT 1
  ) r ON r.failure IS NULL AND r.fetched_at>g.cutoff-interval '6 hours'
)
SELECT encode(convert_to(jsonb_agg(rows ORDER BY stage,team)::text,'UTF8'),'hex') FROM rows;
ROLLBACK;
