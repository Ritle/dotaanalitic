import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolveIdentity } from '../../packages/db/dist/identity.js';
import { prepareReleaseHistory } from '../../packages/db/dist/v1-release-inventory.js';
import { createV1FeatureBuilder, V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const toUs = time => BigInt(Date.parse(time)) * 1000n;
const numeric = /^[1-9][0-9]*$/;
const digest = /^[a-f0-9]{64}$/;

async function load(path, expectedFormat) {
  const bytes = await readFile(path);
  const data = JSON.parse(bytes);
  assert.equal(data.format, expectedFormat, 'unexpected input format');
  return { data, path, sha256: sha(bytes) };
}

function expectedRoster(input, teamId, targetNode, cutoff) {
  const prior = input.nodes.filter(node => node.completed && node.teams.includes(teamId) &&
    node.nodeId !== targetNode.nodeId && node.seriesId !== null && node.maps.length > 0);
  assert(new Set(prior.map(n => n.seriesId)).size >= 2, 'two earlier series required');
  const ids = prior.flatMap(node => node.maps);
  assert.equal(new Set(ids).size, ids.length, 'duplicate map in earlier series');
  const rows = prior.flatMap(node => node.maps.map(matchId => {
    const map = input.maps.find(map => map.matchId === matchId);
    assert(map && map.seriesId === node.seriesId && map.leagueId === input.leagueId &&
      digest.test(map.sourceSha256), 'map source mismatch');
    assert(toUs(map.startedAt) < toUs(map.fetchedAt) && toUs(map.fetchedAt) < cutoff, 'map outside cutoff');
    assert.deepEqual([...map.teams].sort(), [...node.teams].sort(), 'map team mismatch');
    const firstSlot = map.teams[0] === teamId ? 0 : 128;
    const accounts = Array.from({ length: 5 }, (_, index) => {
      const slots = map.players.filter(player => player.slot === firstSlot + index);
      assert(slots.length === 1 && numeric.test(slots[0].accountId), 'missing numeric account');
      return slots[0].accountId;
    }).sort();
    assert.equal(new Set(accounts).size, 5, 'duplicate account');
    return { matchId, fetchedAt: map.fetchedAt, accounts };
  }));
  const reference = rows[0].accounts;
  assert(rows.every(row => row.accounts.join(':') === reference.join(':')), 'inconsistent prior rosters');
  return { teamId, priorSeries: prior.map(node => node.seriesId), priorMaps: rows.map(row => row.matchId),
    observedBy: rows.map(row => row.fetchedAt).sort().at(-1), accounts: reference };
}

function assess(input, target, histories) {
  const cutoff = toUs(target.scheduledAt);
  assert(target.status === 'not_started' && target.bestOf === 3 &&
    toUs(input.scheduleFetchedAt) < cutoff && toUs(input.nodesFetchedAt) < cutoff, 'upcoming BO3 required');
  assert(target.teams.length === 2 && new Set(target.teams.map(team => team.valveTeamId)).size === 2,
    'two distinct teams required');
  const node = input.nodes.find(node => node.nodeId === target.nodeId);
  assert(node && !node.completed && !node.maps.length && node.seriesId === null, 'target must be unplayed');
  assert.deepEqual([...node.teams].sort(), target.teams.map(team => team.valveTeamId).sort(), 'team binding mismatch');
  const rosters = target.teams.map(team => expectedRoster(input, team.valveTeamId, node, cutoff));
  const selectedAt = [input.scheduleFetchedAt, input.nodesFetchedAt, ...rosters.map(roster => roster.observedBy)]
    .map(toUs).reduce((a, b) => a > b ? a : b);

  const coverage = histories.map(history => {
    const snapshotAt = BigInt(history.snapshotAtUs);
    assert(snapshotAt < cutoff, 'history snapshot at or after cutoff');
    const sides = rosters.map(roster => roster.accounts.map(accountId => {
      const link = resolveIdentity(history.identities, accountId, null);
      assert.equal(link.status, 'verified', 'account has no unique verified identity');
      return { accountId, playerId: link.playerId };
    }));
    const builder = createV1FeatureBuilder({ ...history, snapshotAtUs: String(snapshotAt > selectedAt ? snapshotAt : selectedAt),
      maps: history.maps.filter(map => BigInt(map.startedAtUs) < cutoff && BigInt(map.completedAtUs) < cutoff &&
        map.seriesKey !== `pandascore:${target.matchId}`) });
    const result = builder({
      schemaVersion: 1, cutoffAtUs: String(cutoff), targetMatchId: null, teamA: sides[0], teamB: sides[1],
      lineup: { basis: 'expected', source: 'same_edition_prior_numeric_lineups', selectedAtUs: String(selectedAt),
        revision: sha(JSON.stringify({ matchId: target.matchId, rosters })) },
    });
    return { status: result.status, minimumPlayerMaps: result.coverage.minimumPlayerMaps,
      playersMeetingMinimum: result.coverage.playersMeetingMinimum, reasons: result.reasons };
  });
  return { ...target, lineupObservedBy: new Date(Number(selectedAt / 1000n)).toISOString(), rosters, coverage };
}

try {
  const [inputPath, pc1Path, pc2Path, ...extra] = process.argv.slice(2);
  assert(inputPath && pc1Path && pc2Path && !extra.length, 'Usage: audit-bo3-observed-rosters INPUT.json PC1.json PC2.json');
  const [input, ...sources] = await Promise.all([
    load(inputPath, 'bo3-observed-roster-history-input-v1'),
    load(pc1Path, 'v1-release-inventory-v1'),
    load(pc2Path, 'v1-release-inventory-v1'),
  ]);
  const histories = sources.map(({ data }) => prepareReleaseHistory(data).history);
  assert(histories.every(history => !history.syntheticOnly), 'real history required');
  const report = { format: 'bo3-observed-roster-history-coverage-v1',
    inputs: [input, ...sources].map(({ path, sha256 }) => ({ path, sha256 })),
    leagueId: input.data.leagueId, minimumPlayerMaps: V1_FEATURE_POLICY.minCompletedProMapsPerPlayer,
    sourceBasis: 'conditional_on_repeated_prior_lineups', newProviderPlayerLinks: 0, forecastsIssued: 0,
    rows: input.data.targets.map(target => assess(input.data, target, histories)) };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error('Observed roster audit failed:', error.code === 'ERR_ASSERTION' ? error.message.split('\n')[0] : error.code ?? error.name);
  process.exitCode = 1;
}
