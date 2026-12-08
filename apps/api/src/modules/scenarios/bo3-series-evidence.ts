import {sql, type Db, type Executor} from '@dota/db';
import {CatalogIdSchema} from '@dota/contracts';
import {z} from 'zod';
import {selectBo3Series, type LocalSeriesCandidate} from './bo3-series-selection.js';

type Meeting = {
  providerMatchId: string; leagueId: string; editionId: string; tournamentId: string;
  teamA: {providerTeamId: string}; teamB: {providerTeamId: string};
};
type PlayedPeriod = {startedAt: string; endedAt: string};
const clock = z.iso.datetime({offset: true}).nullable();
const member = z.object({
  seriesId: CatalogIdSchema, fixtureId: CatalogIdSchema.nullable(), bestOf: z.union([
    z.literal(1), z.literal(2), z.literal(3), z.literal(5)
  ]).nullable(), startedAt: clock, endedAt: clock
}).strict().refine(m => m.startedAt === null && m.endedAt === null
  || m.startedAt !== null && m.endedAt !== null && Date.parse(m.startedAt) < Date.parse(m.endedAt));
const inventory = z.array(member).refine(rows => new Set(rows.map(m => m.seriesId)).size === rows.length);
const unresolved = (reason: string) => ({status: 'unresolved' as const, reason});

type Review = {
  id: string; league_id: string | null; low_team: string | null; high_team: string | null; a_is_low: boolean;
  team_conflict: boolean;
  covered_from: Date; covered_until: Date; fetched_at: Date; complete: boolean; members: unknown; source_ref: string;
};
type NativeSeries = {series_id: string | null; league_id: string | null; team_a: string; team_b: string; best_of: number};

// The caller supplies the played interval from an already validated BO3 receipt.
// All lookups, including competing bindings, see the same retrospective snapshot.
export function readBo3SeriesSelection(db: Db, owner: string, meeting: Meeting, played: PlayedPeriod) {
  return db.transaction().setIsolationLevel('repeatable read').execute(tx => selectBo3InSnapshot(tx, owner, meeting, played));
}

export type FirstMapAnchor = {
  seriesId: string; firstMapId: string; leagueId: string; teamAId: string; teamBId: string;
};

async function conflictingScope(db: Executor, owner: string, meeting: Meeting, seriesId: string, reviewId: string | null) {
  const collision = await sql`WITH latest AS (
    SELECT DISTINCT ON (panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high) id,members
    FROM bo3_pair_reviews WHERE owner_user_id=${owner}::uuid AND recorded_at<=now()
    ORDER BY panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,revision DESC
  ) SELECT 1 FROM latest CROSS JOIN LATERAL jsonb_array_elements(members) entry
    WHERE id IS DISTINCT FROM ${reviewId}::bigint
      AND (entry->>'fixtureId'=${meeting.providerMatchId} OR entry->>'seriesId'=${seriesId}) LIMIT 1`.execute(db);
  return collision.rows.length > 0;
}

export async function selectBo3InSnapshot(tx: Executor, owner: string, meeting: Meeting, played: PlayedPeriod, anchor?: FirstMapAnchor) {
  const a = meeting.teamA.providerTeamId, b = meeting.teamB.providerTeamId;
  const {rows: [review]} = await sql<Review>`
    SELECT r.id::text,l.id::text league_id,r.covered_from,r.covered_until,r.fetched_at,r.complete,r.members,r.source_ref,
      r.panda_team_low=${a}::bigint a_is_low,tl.id::text low_team,th.id::text high_team,
      (lo.conflict IS TRUE OR hi.conflict IS TRUE) team_conflict
    FROM bo3_pair_reviews r
    LEFT JOIN leagues l ON l.opendota_league_id=r.opendota_league_id
    LEFT JOIN LATERAL bo3_team_decisions(r.owner_user_id,r.tournament_id,r.panda_team_low,r.opendota_league_id) lo ON true
    LEFT JOIN LATERAL bo3_team_decisions(r.owner_user_id,r.tournament_id,r.panda_team_high,r.opendota_league_id) hi ON true
    LEFT JOIN teams tl ON tl.opendota_team_id=lo.native_id AND
      ((lo.global_decision=r.low_org_decision AND lo.global_confirmed_at<=r.recorded_at) OR
       (lo.stage_decision=r.low_stage_decision AND lo.stage_confirmed_at<=r.recorded_at))
    LEFT JOIN teams th ON th.opendota_team_id=hi.native_id AND
      ((hi.global_decision=r.high_org_decision AND hi.global_confirmed_at<=r.recorded_at) OR
       (hi.stage_decision=r.high_stage_decision AND hi.stage_confirmed_at<=r.recorded_at))
    WHERE r.owner_user_id=${owner}::uuid AND r.panda_league_id=${meeting.leagueId}::bigint
      AND r.edition_id=${meeting.editionId}::bigint AND r.tournament_id=${meeting.tournamentId}::bigint
      AND r.panda_team_low=least(${a}::bigint,${b}::bigint) AND r.panda_team_high=greatest(${a}::bigint,${b}::bigint)
      AND r.recorded_at<=now() ORDER BY r.revision DESC LIMIT 1`.execute(tx);
  if (!review && anchor) {
    const {rows: conflictingTeams} = await sql`SELECT 1 FROM
      (VALUES (${a}::bigint,${anchor.teamAId}::bigint),(${b}::bigint,${anchor.teamBId}::bigint)) AS side(panda,team)
      JOIN teams t ON t.id=side.team JOIN leagues l ON l.id=${anchor.leagueId}::bigint
      CROSS JOIN LATERAL bo3_team_decisions(${owner},${meeting.tournamentId},side.panda,l.opendota_league_id) d
      WHERE d.conflict OR d.native_id IS DISTINCT FROM t.opendota_team_id LIMIT 1`.execute(tx);
    if (conflictingTeams.length) return unresolved('TEAM_MAPPING_CONFLICT');
    if (await conflictingScope(tx, owner, meeting, anchor.seriesId, null)) return unresolved('BINDING_CONFLICT');
    return {status:'selected' as const, basis:'first_map' as const, ...anchor};
  }
  if (!review?.league_id) return unresolved('SCOPE_MAPPING_MISSING');
  if (review.team_conflict) return unresolved('TEAM_MAPPING_CONFLICT');
  const low = review.low_team, high = review.high_team;
  if (!low || !high || low === high) return unresolved('TEAM_MAPPING_MISSING');
  const parsed = inventory.safeParse(review.members);
  if (!parsed.success || parsed.data.some(m => m.endedAt && Date.parse(m.endedAt) > review.fetched_at.getTime()))
    return unresolved('REVIEW_INVALID');

  const period = {startMs: Date.parse(played.startedAt), endMs: Date.parse(played.endedAt)};
  if (!Number.isFinite(period.startMs) || !Number.isFinite(period.endMs) || period.startMs >= period.endMs)
    return unresolved('FIXTURE_TIME_UNKNOWN');
  const members = new Map(parsed.data.map(m => [m.seriesId, m]));
  const direct = parsed.data.flatMap(m => m.fixtureId
    ? [{providerMatchId: m.fixtureId, seriesId: m.seriesId, source: 'direct' as const}] : []);
  const teams = review.a_is_low ? [low, high] as const : [high, low] as const;
  const covers = review.covered_from.getTime() <= period.startMs && review.covered_until.getTime() >= period.endMs;
  if (anchor) {
    const m = members.get(anchor.seriesId);
    const incompatibleLink = direct.some(link =>
      (link.providerMatchId === meeting.providerMatchId) !== (link.seriesId === anchor.seriesId));
    if (anchor.leagueId !== review.league_id || anchor.teamAId !== teams[0] || anchor.teamBId !== teams[1]
      || incompatibleLink || (covers && review.complete && !m) || (m?.bestOf != null && m.bestOf !== 3)
      || (m?.startedAt && m.endedAt && (Date.parse(m.endedAt) <= period.startMs || Date.parse(m.startedAt) >= period.endMs))
      || await conflictingScope(tx, owner, meeting, anchor.seriesId, review.id)) return unresolved('BINDING_CONFLICT');
    return {status:'selected' as const, basis:'first_map' as const, ...anchor, reviewId:review.id};
  }
  if (!covers) return unresolved('SEARCH_INCOMPLETE');
  const ownDirect = direct.find(link => link.providerMatchId === meeting.providerMatchId);
  const listed = [...members.keys()];
  const {rows: native} = await sql<NativeSeries>`
    WITH pair AS (
      SELECT id,provider_series_id FROM series WHERE provider='opendota' AND (league_id=${review.league_id}::bigint OR league_id IS NULL)
        AND least(team_a_id,team_b_id)=least(${low}::bigint,${high}::bigint)
        AND greatest(team_a_id,team_b_id)=greatest(${low}::bigint,${high}::bigint)
    )
    SELECT s.provider_series_id series_id,s.league_id::text,s.team_a_id::text team_a,s.team_b_id::text team_b,s.best_of
    FROM series s WHERE s.provider='opendota' AND (s.id IN (SELECT id FROM pair)
      OR s.provider_series_id IN (SELECT provider_series_id FROM pair) OR s.provider_series_id=ANY(${listed}::text[]))`.execute(tx);
  const candidates: LocalSeriesCandidate[] = [];
  const scopeId = meeting.tournamentId;
  for (const row of native) {
    if (ownDirect && ownDirect.seriesId !== row.series_id) continue;
    if (!row.series_id) return unresolved('CANDIDATE_INCOMPLETE');
    const m = members.get(row.series_id);
    if (m && (row.league_id !== review.league_id || ![low, high].includes(row.team_a) || ![low, high].includes(row.team_b)
      || (m.bestOf !== null && row.best_of !== m.bestOf))) return unresolved('CANDIDATE_CONFLICT');
    candidates.push({seriesId: row.series_id, teams: [row.team_a, row.team_b], scopeId: m ? scopeId : null,
      bestOf: m?.bestOf ?? null, period: m?.startedAt && m.endedAt
        ? {startMs: Date.parse(m.startedAt), endMs: Date.parse(m.endedAt)} : null});
  }

  const {rows: legacy} = await sql<{providerMatchId: string; seriesId: string; source: 'first_map'}>`
    SELECT provider_match_id::text AS "providerMatchId",provider_series_id AS "seriesId",'first_map' AS source
    FROM v1_schedule_result_bindings WHERE owner_user_id=${owner}::uuid AND recorded_at<=now()
      AND (provider_match_id=${meeting.providerMatchId}::bigint OR provider_series_id=ANY(${listed}::text[]))`.execute(tx);
  const result = selectBo3Series({
    fixture: {providerMatchId: meeting.providerMatchId, teams, scopeId, period}, candidates, bindings: [...legacy, ...direct],
    coverage: review.complete ? {scopeId, teams, evidenceRef: review.source_ref, seriesIds: listed,
      period: {startMs: review.covered_from.getTime(), endMs: review.covered_until.getTime()}} : null
  });
  if (result.status !== 'selected') return result;

  if (await conflictingScope(tx, owner, meeting, result.seriesId, review.id)) return unresolved('BINDING_CONFLICT');
  return {...result, reviewId:review.id, leagueId:review.league_id, teamAId:teams[0], teamBId:teams[1], firstMapId:null};
}
