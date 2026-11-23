import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { prepareReleaseHistory } from '../../packages/db/dist/v1-release-inventory.js';
import { createV1FeatureBuilder, V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const toUs = time => BigInt(Date.parse(time)) * 1000n;

async function load(file, format) {
  const bytes = await readFile(file);
  const value = JSON.parse(bytes);
  assert.equal(value.format, format);
  return { value, sha256: sha(bytes) };
}

function compare(input, binding, inventories) {
  const { schedule, rosters } = input;
  const minimum = V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;
  const positions = schedule.rows.filter(row => row.bestOf === 3);
  const links = new Map(binding.links.map(link => [link.providerPlayerId, link]));
  assert.equal(links.size, binding.links.length, 'duplicate player binding');
  const snapshots = inventories.map(({ value }) => {
    const { history } = prepareReleaseHistory(value);
    assert(!history.syntheticOnly, 'real history required');
    return history;
  });
  const firstMapIds = new Set(snapshots[0].maps.map(map => map.matchId));
  const extraMaps = snapshots[1].maps.filter(map => !firstMapIds.has(map.matchId));
  const rows = [];
  for (const match of positions) {
    const cutoff = toUs(match.scheduledAt);
    assert(match.status === 'not_started' && toUs(schedule.receipt.fetchedAt) < cutoff, 'future schedule required');
    const stage = rosters.find(source => source.stageId === match.stageId);
    const teams = match.teamIds.map(id => stage?.data?.find(team => team.providerTeamId === id));
    const sides = teams.map(team => team?.players.flatMap(player => {
      const link = links.get(player.providerPlayerId);
      return link ? [{ playerId: link.playerId, accountId: link.accountId }] : [];
    }) ?? []);
    const rosterCounts = teams.map(team => team?.players.length ?? 0);
    const linkedCounts = sides.map(side => side.length);
    const members = sides.flat();
    const row = { matchId: match.matchId, stageId: match.stageId, scheduledAt: match.scheduledAt,
      teams: match.teamIds.map((id, index) => teams[index]?.name ?? id),
      rosterCounts, linkedCounts, first: null, second: null, playersWithMoreMaps: null, extraMapsUsed: null };
    rows.push(row);
    if (teams.length !== 2 || [...rosterCounts, ...linkedCounts].some(count => count !== 5) ||
      new Set(members.map(p => p.accountId)).size !== 10 || new Set(members.map(p => p.playerId)).size !== 10) continue;

    const observedAtUs = [schedule.receipt.fetchedAt, stage.source.fetchedAt, binding.observedAt]
      .map(toUs).reduce((a, b) => a > b ? a : b);
    if (observedAtUs >= cutoff || snapshots.some(history => BigInt(history.snapshotAtUs) >= cutoff)) continue;
    const scenario = {
      schemaVersion: 1, cutoffAtUs: cutoff.toString(), targetMatchId: null, teamA: sides[0], teamB: sides[1],
      lineup: { basis: 'expected', source: 'pandascore_tournament_roster', selectedAtUs: observedAtUs.toString(),
        revision: sha(JSON.stringify({ matchId: match.matchId, rosters: stage.source.payloadSha256, sides })) },
    };
    const results = snapshots.map(history => {
      const snapshotAtUs = BigInt(history.snapshotAtUs) > observedAtUs ? history.snapshotAtUs : observedAtUs.toString();
      return createV1FeatureBuilder({ ...history, snapshotAtUs,
        maps: history.maps.filter(map => map.seriesKey !== `pandascore:${match.matchId}` &&
          BigInt(map.startedAtUs) < cutoff && BigInt(map.completedAtUs) < cutoff) })(scenario);
    });
    const summarize = result => ({ status: result.status, reasons: result.reasons,
      playersMeetingMinimum: result.coverage.playersMeetingMinimum, minimumPlayerMaps: result.coverage.minimumPlayerMaps });
    [row.first, row.second] = results.map(summarize);
    const before = new Map([...results[0].teamA, ...results[0].teamB].map(player => [player.playerId, player.maps]));
    row.playersWithMoreMaps = [...results[1].teamA, ...results[1].teamB]
      .filter(player => player.maps > before.get(player.playerId)).length;
    const used = new Set(results[1].history.usedMatchIds);
    const accounts = new Set(members.map(member => member.accountId));
    row.extraMapsUsed = extraMaps.filter(map => used.has(map.matchId) &&
      [...map.teamA, ...map.teamB].some(member => accounts.has(member.accountId))).length;
  }

  return {
    minimum, extraHistoryMaps: extraMaps.length, scheduledBo3: rows.length,
    pairsKnown: rows.filter(row => row.teams.length === 2).length,
    comparable: rows.filter(row => row.first !== null).length,
    readyFirst: rows.filter(row => row.first?.status === 'ready').length,
    readySecond: rows.filter(row => row.second?.status === 'ready').length,
    newlyReady: rows.filter(row => row.first && row.first.status !== 'ready' && row.second.status === 'ready').length,
    rows,
  };
}

try {
  assert.equal(process.argv.length, 6, 'Usage: audit-shared-bo3-history SCHEDULE.json LINKS.json PC1.json PC2.json');
  const files = process.argv.slice(2);
  const [input, binding, ...inventories] = await Promise.all(files.map((file, index) => load(file,
    ['shared-bo3-coverage-input-v1', 'shared-bo3-coverage-links-v1'][index] ?? 'v1-release-inventory-v1')));
  const report = {
    format: 'shared-bo3-history-coverage-v1',
    schedule: input.value.schedule.receipt,
    rosterReceipts: input.value.rosters.map(({ stageId, source, error }) => ({ stageId, source, error })),
    linksObservedAt: binding.value.observedAt,
    inputs: [input, binding, ...inventories].map(({ sha256 }, index) => ({ path: files[index], sha256 })),
    ...compare(input.value, binding.value, inventories),
    basis: 'expected_lineups_coverage_only', registrationPerformed: false, forecastsIssued: 0,
  };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error('BO3 history coverage audit failed:', error.code ?? error.name);
  process.exitCode = 1;
}
