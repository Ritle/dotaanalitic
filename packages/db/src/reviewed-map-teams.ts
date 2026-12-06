import {sql} from 'kysely';

/**
 * Descriptive history only. Fill absent organization IDs with a complete,
 * consistent post-match observation. Never replace a recorded map side.
 */
export function reviewedMapTeamsJoin(snapshotAt:string){
  return sql`LEFT JOIN LATERAL (
    SELECT min(radiant.id) AS radiant_team_id,min(dire.id) AS dire_team_id
    FROM match_field_observations obs
    LEFT JOIN teams radiant ON radiant.id::text=obs.value->>'radiantTeamId'
    LEFT JOIN teams dire ON dire.id::text=obs.value->>'direTeamId'
    WHERE m.is_pro IS TRUE AND m.ingest_state<>'conflict'
      AND (m.radiant_team_id IS NULL OR m.dire_team_id IS NULL)
      AND obs.match_id=m.id AND obs.field_name='context.teams' AND obs.context_sha256 IS NOT NULL
      AND obs.earliest_stage='post_match' AND obs.availability_class IN ('retrospective_fact','verified_asof')
      AND obs.review_state IN ('accepted','conflict') AND nullif(btrim(obs.evidence_ref),'') IS NOT NULL
      AND obs.fetched_at<=${snapshotAt}::timestamptz
      AND (obs.event_at IS NULL OR obs.event_at<=${snapshotAt}::timestamptz)
      AND (obs.known_at IS NULL OR obs.known_at<=${snapshotAt}::timestamptz)
    HAVING bool_and(obs.review_state='accepted' AND radiant.id IS NOT NULL AND dire.id IS NOT NULL AND radiant.id<>dire.id)
      AND count(DISTINCT radiant.id)=1 AND count(DISTINCT dire.id)=1
      AND (m.radiant_team_id IS NULL OR min(radiant.id)=m.radiant_team_id)
      AND (m.dire_team_id IS NULL OR min(dire.id)=m.dire_team_id)
  ) reviewed_teams ON TRUE`;
}

export function mapTeamIds(includeReviewedTeams:boolean){
  return includeReviewedTeams
    ? {radiant:sql`coalesce(m.radiant_team_id,reviewed_teams.radiant_team_id)`,dire:sql`coalesce(m.dire_team_id,reviewed_teams.dire_team_id)`}
    : {radiant:sql`m.radiant_team_id`,dire:sql`m.dire_team_id`};
}
