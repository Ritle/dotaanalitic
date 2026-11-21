import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { prepareReleaseHistory } from '../../packages/db/dist/v1-release-inventory.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { seriesCandidateProbability } from '../../packages/prediction/dist/series/candidate.js';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';
import { buildSeriesFeatures } from './series-development-core.mjs';

const sources = {
  inventory: ['.tools/s309-wallachia-local-inventory-r1.json', '6959b6e2bac60e3ec471b87ed65c36b1bba1e1d61bb445d4aa88d5d3fe0a6de8'],
  membership: ['docs/evidence/s3-01-e1-series-source.json', 'd4f9404cd0373869702e7649e16d5b329c7be481c4a435b9d7c7d3ae9f7fc659'],
  evaluation: ['docs/evidence/s3-09-series-development-evaluation.json', '59794592350a3ab77d40bbc67e6560ba537d61306226b9ec2df84b0a58816018'],
};

async function pinned([path, sha]) {
  const bytes = await readFile(new URL('../../' + path, import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha, path);
  return JSON.parse(bytes);
}

// Equal-weight blend fixed before replaying this development cohort.
export function midpointProbability(map) {
  return (map + seriesCandidateProbability(map, 3)) / 2;
}

async function reconstruct() {
  const [{ inventory, history }, membership] = await Promise.all([
    pinned(sources.inventory).then(prepareReleaseHistory), pinned(sources.membership),
  ]);
  assert.equal(inventory.source.syntheticOnly, false);
  const maps = new Map(inventory.source.candidates.map(m => [m.matchId, m]));
  const metadata = new Map(inventory.metadata.map(m => [m.matchId, m]));
  const eligible = new Map(history.maps.map(m => [m.matchId, m]));
  const aliases = new Map(inventory.source.aliases.filter(a => a.provider === 'opendota').map(a => [a.seriesId, a.providerSeriesId]));
  const rows = [];
  for (const group of membership.rows.filter(g => g.nodeType === 2)) {
    assert.deepEqual(group.reasons, []);
    assert.deepEqual(group.officialMapIds.toSorted(), group.localMapIds.toSorted());
    // The archived membership audit found an incomplete 0:2 node with a single map.
    if (group.providerSeriesId === '952116') {
      assert.equal(group.officialMapIds.length, 1);
      continue;
    }
    const mapIds = group.officialMapIds;
    assert([2, 3].includes(mapIds.length) && new Set(mapIds).size === mapIds.length);
    const games = mapIds.map(id => maps.get(id)).sort((a, b) => a.startedAtUs.localeCompare(b.startedAtUs));
    const first = games[0], lineup = eligible.get(first.matchId);
    const [teamA, teamB] = [first.radiantTeamId, first.direTeamId].sort((a, b) => Number(BigInt(a) - BigInt(b)));
    const seriesKey = 'opendota:' + group.providerSeriesId;
    const radiant = first.radiantTeamId === teamA;
    const result = buildSeriesFeatures(history, { mapIds, firstMapId: first.matchId, seriesKey, cutoffAtUs: first.startedAtUs,
      teamA: radiant ? lineup.teamA : lineup.teamB, teamB: radiant ? lineup.teamB : lineup.teamA,
      lineupSource: 'verified-map-receipt:' + lineup.outcomeReceiptId, selectedAtUs: lineup.fetchedAtUs });
    let winsA = 0, winsB = 0;
    for (const game of games) {
      const meta = metadata.get(game.matchId);
      assert.equal(meta.leagueId, '17765');
      assert.deepEqual([meta.radiantProviderTeamId, meta.direProviderTeamId].sort(), group.teamIds.toSorted());
      assert.equal(aliases.get(game.seriesId), group.providerSeriesId);
      assert.deepEqual([game.radiantTeamId, game.direTeamId].sort(), [teamA, teamB].sort());
      const outcome = game.outcome;
      assert(game.isPro && outcome.status === 'verified' && typeof outcome.teamAWon === 'boolean');
      assert.deepEqual([outcome.teamAId, outcome.teamBId].sort(), [teamA, teamB].sort());
      assert(winsA < 2 && winsB < 2, 'map after deciding win');
      if ((outcome.teamAWon ? outcome.teamAId : outcome.teamBId) === teamA) winsA++;
      else winsB++;
    }
    assert(Math.max(winsA, winsB) === 2);
    rows.push({ seriesKey, cutoffAtUs: first.startedAtUs, mapIds, teamAId: teamA, teamBId: teamB,
      eloDifference: result.status === 'ready' ? result.features.eloDifference : null, reasons: result.reasons, teamAWon: winsA === 2 });
  }
  return rows.sort((a, b) => a.cutoffAtUs.localeCompare(b.cutoffAtUs) || a.seriesKey.localeCompare(b.seriesKey));
}

export function compare(rows) {
  assert.equal(new Set(rows.map(r => r.seriesKey)).size, rows.length, 'duplicate series');
  const seenMaps = rows.flatMap(r => r.mapIds);
  assert.equal(new Set(seenMaps).size, seenMaps.length, 'overlapping maps');
  const ready = rows.filter(r => {
    assert.equal(typeof r.teamAWon, 'boolean');
    if (r.eloDifference === null) { assert(r.reasons.length); return false; }
    assert(Number.isFinite(r.eloDifference) && r.reasons.length === 0);
    return true;
  });
  const models = {};
  for (const key of ['midpoint', 'series', 'map', 'constant']) {
    const observations = ready.map(r => {
      const p = eloLink(r.eloDifference);
      const probability = { midpoint: midpointProbability(p), series: seriesCandidateProbability(p, 3), map: p, constant: 0.5 }[key];
      return { probability, teamAWon: r.teamAWon };
    });
    const { n, correct, ties, brier, logLoss } = forecastMetrics(observations);
    const gaps = [0, 0, 0, 0, 0];
    for (const { probability, teamAWon } of observations) {
      const bin = Math.min(4, Math.floor(probability * 5));
      gaps[bin] += probability - Number(teamAWon);
    }
    models[key] = { n, correct, ties, brier, logLoss, ece: n ? gaps.reduce((sum, gap) => sum + Math.abs(gap), 0) / n : null };
  }
  return models;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, ...extra] = process.argv.slice(2);
  assert(file && !extra.length && ['build', 'verify'].includes(mode));
  const rows = mode === 'build' ? await reconstruct() : JSON.parse(await readFile(file)).rows;
  const models = compare(rows);
  const previous = (await pinned(sources.evaluation)).result;
  const reference = previous.byFormat['3'];
  assert.equal(rows.length, reference.denominator);
  assert.deepEqual(rows.filter(r => r.eloDifference === null).map(r => r.seriesKey).sort(),
    previous.excluded.filter(r => r.bestOf === 3).map(r => r.seriesKey).sort());
  for (const key of ['series', 'map', 'constant']) {
    for (const [metric, value] of Object.entries(models[key]))
      assert(Math.abs(value - reference.models[key][metric]) < 1e-12, key + ' ' + metric);
  }
  const report = { format: 'bo3-midpoint-development-v1', purpose: 'development_only', independent: false, deployable: false,
    leagueId: '17765', lineupBasis: 'first_map_reconstructed', model: '(map + independent_bo3(map)) / 2', fitted: false,
    sources, denominator: rows.length, models, rows };
  if (mode === 'build') await writeFile(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  else assert.deepEqual(report, JSON.parse(await readFile(file)));
  console.log(JSON.stringify(models));
}
