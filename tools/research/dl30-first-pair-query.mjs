import {SCHEDULE_MAX_AGE_MS,scheduleFreshnessReason} from '../../packages/contracts/dist/index.js';

// Find every future pair on the current page, then recover its earliest fresh pre-start
// observation. Sorting the provider IDs makes a side-order change the same pair.
export async function findFirstPairs(db, replayPage=null) {
  const {rows:[page]} = await db.query(`SELECT id,
      to_char(source_fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS fetched,
      to_char((CASE WHEN $1::bigint IS NULL THEN transaction_timestamp() ELSE recorded_at END)
        AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked
    FROM upcoming_source_observations WHERE cache_key='schedule' AND ($1::bigint IS NULL OR id=$1)
    ORDER BY recorded_at DESC,id DESC LIMIT 1`,[replayPage]);
  if (!page) return {pageId:null,pairs:[],reason:'schedule_missing'};
  const freshness = scheduleFreshnessReason(page.fetched,page.checked);
  if (freshness) return {pageId:page.id,pairs:[],reason:freshness};
  const {rows} = await db.query(`WITH observations AS (
    SELECT o.provider_match_id,o.schedule_observation_id,o.scheduled_at,o.observed_at,
      least((opponents->0->>'providerTeamId')::bigint,(opponents->1->>'providerTeamId')::bigint) AS a,
      greatest((opponents->0->>'providerTeamId')::bigint,(opponents->1->>'providerTeamId')::bigint) AS b
    FROM bo3_readiness_observations o JOIN upcoming_source_observations s ON s.id=o.schedule_observation_id
    WHERE o.provider_tournament_id=22545 AND o.provider_edition_id=11243
      AND jsonb_array_length(opponents)=2 AND o.observed_at<o.scheduled_at
      AND s.source_fetched_at<=o.observed_at AND o.observed_at<s.source_fetched_at+$2*interval '1 millisecond'
  ) SELECT DISTINCT ON (p.provider_match_id) p.provider_match_id::text AS "meetingId",
      first.schedule_observation_id::text AS "pageId",p.a::text AS team1,p.b::text AS team2
    FROM observations p JOIN observations first ON first.provider_match_id=p.provider_match_id
      AND first.a=p.a AND first.b=p.b AND first.observed_at<=p.observed_at
    WHERE p.schedule_observation_id=$1 AND p.a<>p.b
      AND $3::timestamptz<p.scheduled_at
    ORDER BY p.provider_match_id,first.observed_at,first.schedule_observation_id`,
    [page.id,SCHEDULE_MAX_AGE_MS,page.checked]);
  return {pageId:page.id,pairs:rows};
}
