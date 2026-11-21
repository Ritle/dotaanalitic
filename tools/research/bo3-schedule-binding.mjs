import assert from 'node:assert/strict';
import { SchedulePageCacheDataSchema, scheduleFreshnessReason, schedulePageEndpoint } from '../../packages/contracts/dist/index.js';
import { sql } from '../../packages/db/dist/index.js';
import { PageScheduleTargetRepository } from '../../packages/db/dist/schedule-page-targets.js';
import { validateScheduleMapping, scheduleTargetReasons } from '../../packages/db/dist/v1-schedule-target.js';
import { registrySha } from '../../packages/db/dist/v1-registry.js';

// Resolve the same 200-page history and per-page precedence as current_forecast_schedule_v2,
// using only observations already recorded when the frozen feature inventory closed.
async function observationAt(tx, matchId, cutoff) {
  const { rows: [row] } = await sql`WITH recent AS (
    SELECT * FROM forecast_schedule_observations_v2 WHERE recorded_at <= ${cutoff}::timestamptz
    ORDER BY recorded_at DESC, page ASC, id DESC LIMIT 200
  ), per_page AS (
    SELECT DISTINCT ON (page) * FROM recent WHERE EXISTS (SELECT 1 FROM
      jsonb_array_elements(snapshot_text::jsonb->'data') m WHERE m->>'providerMatchId'=${matchId})
    ORDER BY page, recorded_at DESC, id DESC
  ) SELECT id::text AS observation_id, page, source_endpoint, snapshot_sha256, snapshot_text,
    source_fetched_at, source_payload_sha256,
    to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded
    FROM per_page ORDER BY source_fetched_at DESC, recorded_at DESC, page ASC, per_page.id DESC LIMIT 1`.execute(tx);
  assert(row, 'schedule_not_observed');
  assert.equal(registrySha(row.snapshot_text), row.snapshot_sha256);
  const { source, data } = SchedulePageCacheDataSchema.parse(JSON.parse(row.snapshot_text));
  assert.equal(source.endpoint, schedulePageEndpoint(row.page));
  assert.equal(source.endpoint, row.source_endpoint);
  assert.equal(source.payloadSha256, row.source_payload_sha256);
  assert.equal(source.fetchedAt, row.source_fetched_at.toISOString());
  return { id: row.observation_id, endpoint: source.endpoint, snapshotSha256: row.snapshot_sha256,
    fetchedAt: source.fetchedAt, recordedAt: row.recorded, match: data.find(m => m.providerMatchId === matchId) };
}

export async function readBo3Replay(db, predictionId, snapshotSha256) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const { rows: [row] } = await sql`SELECT owner_user_id, snapshot_text FROM v1_runtime_snapshots
      WHERE prediction_id=${predictionId}::uuid`.execute(tx);
    assert(row && registrySha(row.snapshot_text) === snapshotSha256, 'forecast_snapshot_mismatch');
    const snapshot = JSON.parse(row.snapshot_text), { realTarget, scenarioId } = snapshot.request;
    const owner = row.owner_user_id;
    async function recordsAt(at) {
      const { rows: [latest] } = await sql`SELECT request_id FROM v1_schedule_targets
        WHERE owner_user_id=${owner}::uuid AND provider_match_id=${realTarget.providerMatchId}::bigint
        AND recorded_at <= ${at}::timestamptz ORDER BY revision DESC LIMIT 1`.execute(tx);
      assert(latest, 'target_not_selected');
      const target = await new PageScheduleTargetRepository(db).get(owner, latest.request_id, tx);
      const observation = await observationAt(tx, realTarget.providerMatchId, at);
      const { rows: [scenario] } = await sql`SELECT s.id, p.revision, p.input_hash, p.input_snapshot,
        p.source_kind, p.recorded_at FROM scenarios s JOIN scenario_input_snapshots p ON p.scenario_id=s.id
        WHERE s.owner_user_id=${owner}::uuid AND s.id=${scenarioId}::uuid AND p.recorded_at <= ${at}::timestamptz
        ORDER BY p.revision DESC LIMIT 1`.execute(tx);
      assert(scenario, 'lineup_not_selected');
      return { target, observation, scenario };
    }
    // The historical map run supplies both clocks. This replay never creates a series issuance.
    assert.equal(snapshot.status, 'done');
    const cutoff = snapshot.cutoffAt.slice(0, -1) + '000Z';
    assert(snapshot.issuedAt >= cutoff, 'invalid_issue_clock');
    return { snapshot, ...await recordsAt(cutoff), atMapIssue: await recordsAt(snapshot.issuedAt) };
  });
}

function bindAt(snapshot, { target, observation, scenario }, cutoff) {
  const { realTarget, expectedRevision, scenarioId } = snapshot.request;
  const selected = target.record, request = selected.request, first = selected.observation.match;
  const current = observation.match, input = scenario.input_snapshot, frozen = snapshot.scenario;
  assert.equal(realTarget.provider, 'pandascore');
  assert.equal(target.sha256, realTarget.targetSha256, 'target_revision_changed');
  assert.equal(request.requestId, realTarget.targetRequestId, 'target_revision_changed');
  assert.equal(request.providerMatchId, realTarget.providerMatchId, 'meeting_changed');
  validateScheduleMapping(selected.observation, request);
  assert.equal(current.providerMatchId, realTarget.providerMatchId, 'meeting_changed');
  assert.equal(current.seriesBestOf, 3, 'format_changed');
  assert.equal(first.seriesBestOf, 3, 'format_changed');
  assert(current.eventSeries && current.tournament && current.league, 'event_scope_missing');
  for (const [key, field] of [['eventSeries','providerEventSeriesId'],['tournament','providerTournamentId'],['league','providerLeagueId']]) {
    assert.equal(current[key][field], first[key]?.[field], 'event_scope_changed');
  }
  assert.equal(current.scheduledAt, first.scheduledAt, 'scheduled_start_changed');
  validateScheduleMapping(observation, request);
  assert.deepEqual(scheduleTargetReasons(observation, cutoff), []);
  assert.equal(scheduleFreshnessReason(observation.fetchedAt, cutoff), null, 'schedule_not_fresh');
  assert(observation.recordedAt <= cutoff && selected.selectedAt <= cutoff, 'schedule_after_cutoff');
  assert.equal(scenario.id, scenarioId, 'lineup_revision_changed');
  assert.equal(scenario.revision, expectedRevision, 'lineup_revision_changed');
  assert.equal(scenario.revision, frozen.revision, 'lineup_revision_changed');
  assert.equal(scenario.input_hash, frozen.inputHash, 'lineup_hash_changed');
  assert.deepEqual(input, frozen.input, 'lineup_input_changed');
  assert.equal(scenario.recorded_at.toISOString(), frozen.recordedAt);
  assert.equal(scenario.source_kind, 'manual');
  assert.equal(input.confirmedByOwner, true);
  assert.deepEqual(snapshot.features.scenario.lineup, { basis: 'manual', source: 'owner-scenario:' + scenario.id,
    selectedAtUs: (BigInt(scenario.recorded_at.getTime()) * 1000n).toString(), revision: String(scenario.revision) },
    'feature_lineup_revision_changed');
  assert.equal(input.scheduledAt, current.scheduledAt, 'scenario_start_changed');
  assert.equal(input.context.leagueId, request.leagueId, 'scenario_league_changed');
  const teams = ['A','B'].map(side => {
    const teamId = request['team' + side + 'Id'];
    assert.equal(input['team' + side + 'Id'], teamId, 'scenario_opponent_changed');
    const lineup = snapshot.features.scenario['team' + side];
    assert.equal(lineup.length, 5);
    assert.deepEqual(lineup.map(p => p.playerId).sort(), input['lineup' + side].map(p => p.playerId).sort());
    return { teamId, providerTeamId: request['providerTeam' + side + 'Id'], lineup };
  });
  for (const key of ['playerId', 'accountId']) {
    assert.equal(new Set(teams.flatMap(t => t.lineup.map(p => p[key]))).size, 10, 'duplicate_player');
  }
  return teams.sort((a,b) => BigInt(a.teamId) < BigInt(b.teamId) ? -1 : 1);
}

export function bindBo3Lineups(replay) {
  const { snapshot, atMapIssue } = replay;
  const teams = bindAt(snapshot, replay, snapshot.cutoffAt.slice(0, -1) + '000Z');
  assert.deepEqual(bindAt(snapshot, atMapIssue, snapshot.issuedAt), teams);
  return teams;
}
