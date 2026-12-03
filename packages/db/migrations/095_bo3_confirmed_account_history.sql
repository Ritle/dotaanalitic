-- Descriptive coverage. The model and the original selected-account count keep their own inputs.
CREATE FUNCTION bo3_confirmed_account_history(sides jsonb, cutoff timestamptz)
RETURNS TABLE(team_id text, provider_player_id text, selected_account text, confirmed_accounts text[],
              selected_maps integer, group_maps integer)
LANGUAGE sql STABLE AS $$
  WITH active_links AS (
    SELECT primary_id, additional_id FROM player_comparison_accounts
    WHERE confirmed_at < cutoff AND (revoked_at IS NULL OR revoked_at > cutoff)
  ), slots AS (
    SELECT side->>'providerTeamId' AS team, member->>'providerPlayerId' AS provider_player,
           p.id AS selected, p.opendota_account_id::text AS steam, coalesce(l.primary_id,p.id) AS root
    FROM jsonb_array_elements(sides) side
    JOIN expected_roster_catalogue_bindings b ON b.id=(side->>'bindingId')::bigint
    CROSS JOIN LATERAL jsonb_array_elements(b.binding->'players') member
    JOIN players p ON p.id=(member->>'playerId')::bigint AND p.opendota_account_id::text=member->>'accountId'
    LEFT JOIN active_links l ON l.additional_id=p.id
    WHERE side->'lineupReady'='true'::jsonb AND b.recorded_at < cutoff
  ), grouped AS (
    SELECT slots.*,count(*) OVER (PARTITION BY root) AS slot_count FROM slots
  )
  SELECT s.team,s.provider_player,s.steam,accounts.steam_ids,history.selected_maps,
         CASE WHEN s.slot_count=1 THEN history.group_maps END
  FROM grouped s
  CROSS JOIN LATERAL (
    SELECT array_agg(p.id) AS ids,array_agg(p.opendota_account_id::text ORDER BY p.opendota_account_id) AS steam_ids
    FROM (SELECT s.root AS id UNION ALL SELECT additional_id FROM active_links WHERE primary_id=s.root) members
    JOIN players p ON p.id=members.id
  ) accounts
  CROSS JOIN LATERAL (
    SELECT count(DISTINCT h.id) FILTER (WHERE mp.player_id=s.selected)::integer AS selected_maps,
           count(DISTINCT h.id)::integer AS group_maps
    FROM match_players mp JOIN matches h ON h.id=mp.match_id
    WHERE mp.player_id=ANY(accounts.ids) AND h.is_pro IS TRUE AND h.detail_status='complete'
      AND h.ingest_state<>'conflict' AND h.radiant_win IS NOT NULL AND h.duration_seconds>0
      AND greatest(h.started_at+make_interval(secs=>h.duration_seconds),h.created_at,h.updated_at,h.synced_at)<cutoff
  ) history;
$$;

CREATE FUNCTION add_bo3_confirmed_account_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH totals AS (
    SELECT team_id,CASE WHEN count(group_maps)=5 THEN count(*) FILTER (WHERE group_maps>0) END AS covered
    FROM bo3_confirmed_account_history(NEW.opponents,NEW.observed_at) GROUP BY team_id
  )
  SELECT coalesce(jsonb_agg(side || jsonb_build_object('playersWithConfirmedAccountHistory', covered)
    ORDER BY ordinal),'[]'::jsonb) INTO NEW.opponents
  FROM jsonb_array_elements(NEW.opponents) WITH ORDINALITY AS sides(side,ordinal)
  LEFT JOIN totals ON totals.team_id=side->>'providerTeamId';
  RETURN NEW;
END;
$$;

CREATE TRIGGER bo3_readiness_confirmed_accounts BEFORE INSERT ON bo3_readiness_observations
  FOR EACH ROW EXECUTE FUNCTION add_bo3_confirmed_account_coverage();
