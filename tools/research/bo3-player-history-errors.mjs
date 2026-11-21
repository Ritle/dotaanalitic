import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';
import { prepareReleaseHistory, canonicalContextJson } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { buildSeriesFeatures } from './series-development-core.mjs';

const root = new URL('../../', import.meta.url);
const prefix = 'docs/evidence/s3-09-';
const output = new URL(prefix + 'bo3-player-history-errors.json', root);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const dayUs = 86_400_000_000;

// Trace only the maps that actually updated these players' frozen Elo.
export function playerHistory(feature, byId, targetMaps) {
  const cutoff = BigInt(feature.scenario.cutoffAtUs);
  const players = [...feature.teamA.map(p => ({ ...p, side: 'A' })), ...feature.teamB.map(p => ({ ...p, side: 'B' }))];
  const totals = new Map(players.map(p => [p.playerId, { count: 0, last: null }]));
  assert.equal(totals.size, 10);
  assert.equal(new Set(feature.history.usedMatchIds).size, feature.history.usedMatchIds.length);
  for (const id of feature.history.usedMatchIds) {
    const m = byId.get(id);
    const completed = BigInt(m.completedAtUs);
    assert(BigInt(m.startedAtUs) < completed && completed < cutoff && !targetMaps.has(id));
    const members = [...m.teamA, ...m.teamB].map(p => p.playerId);
    assert.equal(members.length, 10);
    assert.equal(new Set(members).size, 10);
    for (const playerId of members) {
      const t = totals.get(playerId);
      if (t) {
        t.count++;
        if (t.last === null || completed > t.last) t.last = completed;
      }
    }
  }
  return players.map(p => {
    const t = totals.get(p.playerId);
    assert.equal(t.count, p.maps);
    return { playerId: p.playerId, accountId: p.accountId, side: p.side, maps: t.count,
      lastCompletedAtUs: t.last?.toString() ?? null, daysSinceLast: t.last === null ? null : Number(cutoff - t.last) / dayUs };
  });
}

function metrics(rows) {
  const { n, correct, ties, accuracy, brier, logLoss } = forecastMetrics(rows);
  return { n, correct, ties, accuracy, brier, logLoss };
}

function banded(rows, key, starts) {
  return starts.map((from, i) => {
    const until = starts[i + 1] ?? null;
    return { from, until, ...metrics(rows.filter(r => r[key] >= from && (until === null || r[key] < until))) };
  });
}

export function summary(rows) {
  return { overall: metrics(rows), byLeastMaps: banded(rows, 'leastMaps', [5, 10, 20, 50]),
    byLongestGapDays: banded(rows, 'longestGapDays', [0, 7, 30, 90]) };
}

async function build() {
  const sources = {};
  async function load(path, expected) {
    const bytes = await readFile(new URL(path, root));
    assert.equal(hash(bytes), expected, path);
    sources[path] = expected;
    return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
  }
  const reference = await load(prefix + 'bo3-calibration-diagnostic.json', '4289b7541d03fb6066712a052b77f15af6c060f1f9e579adef8233777d4176be');
  const artifact = key => load(prefix + key + '.json', reference.sources[key]);
  const rows = [];
  const seenSeries = new Set(), seenMaps = new Set(), denominators = {};
  function record(feature, byId, target, edition, seriesId, teamAWon) {
    assert.equal(feature.status, 'ready');
    assert.equal(feature.features.eloDifference, target.eloDifference);
    assert.equal(typeof teamAWon, 'boolean');
    assert(!seenSeries.has(seriesId));
    seenSeries.add(seriesId);
    for (const id of target.mapIds) { assert(!seenMaps.has(id)); seenMaps.add(id); }
    const players = playerHistory(feature, byId, new Set(target.mapIds));
    assert(players.every(p => p.maps >= 5 && p.daysSinceLast !== null));
    rows.push({ edition, seriesId, cutoffAtUs: feature.scenario.cutoffAtUs, featureSha256: feature.fingerprint,
      players, leastMaps: Math.min(...players.map(p => p.maps)), longestGapDays: Math.max(...players.map(p => p.daysSinceLast)),
      probability: eloLink(target.eloDifference), teamAWon });
  }
  const dev = await artifact('bo3-midpoint-development');
  const dl = prepareReleaseHistory(await load(...dev.sources.inventory));
  assert(!dl.history.syntheticOnly);
  const maps = new Map(dl.history.maps.map(m => [m.matchId, m]));
  const candidate = new Map(dl.inventory.source.candidates.map(m => [m.matchId, m]));
  denominators[dev.leagueId] = dev.denominator;
  for (const r of dev.rows.filter(r => r.eloDifference !== null)) {
    const firstId = r.mapIds.find(id => maps.get(id)?.startedAtUs === r.cutoffAtUs);
    const first = maps.get(firstId);
    const radiantA = candidate.get(firstId).radiantTeamId === r.teamAId;
    const feature = buildSeriesFeatures(dl.history, { mapIds: r.mapIds, seriesKey: r.seriesKey, firstMapId: firstId,
      cutoffAtUs: r.cutoffAtUs, teamA: radiantA ? first.teamA : first.teamB, teamB: radiantA ? first.teamB : first.teamA,
      lineupSource: 'verified-map-receipt:' + first.outcomeReceiptId, selectedAtUs: first.fetchedAtUs });
    record(feature, maps, r, dev.leagueId, r.seriesKey.replace(/^opendota:/, ''), r.teamAWon);
  }
  for (const slug of ['wallachia', 'four-edition']) {
    const key = slug + '-bo3-registration';
    const registration = await artifact(key);
    const terminal = await artifact(slug + '-bo3-terminal-assessment');
    assert.equal(terminal.registrationSha256, reference.sources[key]);
    const labels = new Map(terminal.labels.map(l => [l.seriesId, l]));
    const path = '.tools/s309-wallachia-replayed-inventory-profiles' + (slug === 'wallachia' ? '' : '-four-edition') + '.json';
    const { history } = prepareReleaseHistory(await load(path, registration.sources[path]));
    assert(!history.syntheticOnly);
    const excluded = new Set(registration.rows.flatMap(r => r.mapIds));
    if (slug === 'four-edition') {
      for (const [file, digest] of Object.entries(registration.sources).filter(([f]) => f.endsWith('-membership.json.gz'))) {
        const membership = await load(file, digest);
        for (const m of membership.maps.data) excluded.add(m.match_id);
      }
    } else {
      assert(history.maps.every(m => !excluded.has(m.matchId)));
    }
    const warmup = history.maps.filter(m => !excluded.has(m.matchId));
    const byId = new Map(warmup.map(m => [m.matchId, m]));
    for (const r of registration.rows) {
      denominators[r.edition] = (denominators[r.edition] ?? 0) + 1;
      if (!r.included) continue;
      const cutoff = BigInt(r.scenario.cutoffAtUs);
      const body = { ...history, maps: warmup.filter(m => BigInt(m.startedAtUs) < cutoff && BigInt(m.completedAtUs) < cutoff) };
      delete body.sourceFingerprint;
      const sourceFingerprint = hash(canonicalContextJson(body));
      const feature = createV1FeatureBuilder({ ...body, sourceFingerprint })(r.scenario);
      assert.equal(feature.fingerprint, r.featureSha256);
      const label = labels.get(r.seriesId);
      assert.equal(label.status, 'verified');
      record(feature, byId, r, r.edition, r.seriesId, label.teamAWon);
    }
  }
  const byEdition = Object.fromEntries(Object.entries(denominators).map(([id, denominator]) => {
    const stats = summary(rows.filter(r => r.edition === id));
    const prior = reference.byEdition[id];
    assert.equal(stats.overall.n, prior.n);
    for (const k of ['brier', 'logLoss', 'accuracy']) assert(Math.abs(stats.overall[k] - prior.models.map[k]) < 1e-12);
    return [id, { denominator, ...stats }];
  }));
  return { format: 'bo3-player-history-errors-v1', independent: false, deployable: false, sources,
    basis: 'first-map reconstructed lineups; eligible history observed in frozen inventories only; event-time availability assumed',
    unit: 'one whole series, grouped by the minimum history count and the maximum elapsed time among its ten players',
    denominator: Object.values(denominators).reduce((a,b) => a+b,0), byEdition, pooled: summary(rows), rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  assert(process.argv.length === 3 && ['build', 'verify'].includes(mode));
  const data = await build();
  if (mode === 'build') await writeFile(output, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  else assert.deepEqual(data, JSON.parse(await readFile(output)));
  console.log(mode, data.pooled);
}
