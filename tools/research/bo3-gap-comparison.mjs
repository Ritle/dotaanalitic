import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';

const receipts = {
  wallachia: 'fb8cacfe20cd522b6f3e6a8c0a378ecd2c2b36df487807564ae580b7d9eb11a4',
  'four-edition': 'eca4597bf0f3846211a61117e94a546ad9321743c0dc61b546540429f2e3bd2b',
};
const terminals = {
  wallachia: '9e0d17af2517aa1f41199423cd78347172af77121fec0b8af672899f4c7d21de',
  'four-edition': '161a902439c91955e308b1f0bba7786935b2e4fd1158474023e5699513af8211',
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const reportPath = 'docs/evidence/s3-09-bo3-gap-comparison.json';
async function pinned(path, expected) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), expected, path);
  return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}

function metrics(rows, key) {
  const { reliability: tenths, ...stats } = forecastMetrics(rows.map(r => ({ probability: r[key], teamAWon: r.teamAWon })));
  const reliability = [];
  let calibrationError = 0;
  for (let i = 0; i < tenths.length; i += 2) {
    const pair = tenths.slice(i, i + 2);
    const n = pair[0].n + pair[1].n;
    const weighted = field => pair.reduce((sum, b) => sum + b.n * (b[field] ?? 0), 0);
    const p = weighted('meanProbability'), y = weighted('observedWinRate');
    calibrationError += Math.abs(p - y);
    reliability.push({ lower: pair[0].lower, upper: pair[1].upper, n,
      meanProbability: n ? p / n : null, observedWinRate: n ? y / n : null });
  }
  const bias = rows.reduce((s, r) => s + r[key] - Number(r.teamAWon), 0);
  return { ...stats, reliability, ece: stats.n ? calibrationError / stats.n : null,
    absoluteMeanBias: stats.n ? Math.abs(bias / stats.n) : null };
}

export function compare(rows) {
  const before = metrics(rows, 'before'), after = metrics(rows, 'after');
  const delta = {};
  for (const key of ['correct', 'accuracy', 'brier', 'logLoss', 'ece', 'absoluteMeanBias']) {
    delta[key] = after[key] === null || before[key] === null ? null : after[key] - before[key];
  }
  return { before, after, delta, changed: rows.filter(r => r.before !== r.after).length,
    flipped: rows.filter(r => (r.before - 0.5) * (r.after - 0.5) < 0).length };
}

async function heldMaps(scope, registration) {
  const excluded = new Set(registration.rows.flatMap(r => r.mapIds));
  if (scope === 'wallachia') {
    const file = 'docs/evidence/s3-09-wallachia-series-registers.json.gz';
    const graph = (await pinned(file, registration.sources[file])).find(r => r.path === '.tools/s309-wallachia-series-graph.json');
    assert.equal(sha(graph.content), graph.sha256);
    for (const m of JSON.parse(graph.content).opendota.rows) excluded.add(String(m.match_id));
  } else {
    const files = Object.entries(registration.sources).filter(([path]) => path.endsWith('-membership.json.gz'));
    assert.equal(files.length, 4);
    for (const [path, hash] of files) {
      for (const m of (await pinned(path, hash)).maps.data) excluded.add(String(m.match_id));
    }
  }
  return excluded;
}

function replay(history, scenario) {
  const cutoff = BigInt(scenario.cutoffAtUs);
  const { sourceFingerprint: ignored, ...body } = history;
  body.maps = history.maps.filter(m => BigInt(m.startedAtUs) < cutoff && BigInt(m.completedAtUs) < cutoff);
  const feature = createV1FeatureBuilder({ ...body, sourceFingerprint: sha(canonicalContextJson(body)) })(scenario);
  assert.equal(feature.status, 'ready');
  return feature;
}

async function scopeComparison(scope) {
  const base = 'docs/evidence/s3-09-';
  const receipt = await pinned(base + 'bo3-gap-import-' + scope + '.json', receipts[scope]);
  const terminal = await pinned(base + scope + '-bo3-terminal-assessment.json', terminals[scope]);
  const registration = await pinned(base + scope + '-bo3-registration.json', terminal.registrationSha256);
  const original = '.tools/s309-wallachia-replayed-inventory-profiles' + (scope === 'wallachia' ? '' : '-four-edition') + '.json';
  assert.equal(registration.sources[original], receipt.originalInventorySha256);
  const excluded = await heldMaps(scope, registration);
  async function history(path, hash) {
    const { history } = prepareReleaseHistory(await pinned(path, hash));
    assert(!history.syntheticOnly);
    return { ...history, maps: history.maps.filter(m => !excluded.has(m.matchId)) };
  }
  const before = await history(original, receipt.originalInventorySha256);
  const after = await history(receipt.inventory.path, receipt.inventory.sha256);
  const targeted = new Set(receipt.uses.map(u => u.series));
  assert(receipt.uses.every(u => u.used && receipt.eligible.includes(u.matchId) && !excluded.has(u.matchId)));
  const labels = new Map(terminal.labels.map(l => [l.seriesId, l]));
  const selected = registration.rows.filter(r => r.included);
  assert.equal(labels.size, terminal.labels.length);
  assert.deepEqual([...labels.keys()].sort(), selected.map(r => r.seriesId).sort());
  const rows = [];
  for (const r of selected) {
    const previous = replay(before, r.scenario), updated = replay(after, r.scenario);
    assert.equal(previous.fingerprint, r.featureSha256);
    assert.equal(previous.features.eloDifference, r.eloDifference);
    const label = labels.get(r.seriesId);
    assert.equal(label.status, 'verified');
    assert.deepEqual(label.maps.map(m => m.mapId).sort(), r.mapIds.toSorted());
    const first = label.maps.toSorted((a,b) => a.startedAt.localeCompare(b.startedAt))[0];
    assert.equal(r.scenario.targetMatchId, first.mapId);
    assert.equal(BigInt(r.scenario.cutoffAtUs), BigInt(Date.parse(first.startedAt)) * 1000n);
    rows.push({ scope, edition: r.edition, seriesId: r.seriesId, targeted: targeted.has(r.seriesId),
      cutoffAtUs: r.scenario.cutoffAtUs, beforeFeatureSha256: previous.fingerprint, afterFeatureSha256: updated.fingerprint,
      before: eloLink(previous.features.eloDifference), after: eloLink(updated.features.eloDifference), teamAWon: label.teamAWon });
  }
  assert.equal(rows.filter(r => r.targeted).length, targeted.size);
  const result = compare(rows);
  for (const key of ['n','correct','ties','accuracy','brier','logLoss','ece','absoluteMeanBias']) {
    assert(Math.abs(result.before[key] - terminal.assessment.map[key]) < 1e-12, scope + ' ' + key);
  }
  console.log(scope, rows.length);
  return { rows, result, sources: { receipt: receipts[scope], registration: terminal.registrationSha256,
    terminal: terminals[scope], before: receipt.originalInventorySha256, after: receipt.inventory.sha256 } };
}

async function run(mode) {
  assert(['build','verify'].includes(mode));
  const rows = [], scopes = {}, sources = {};
  for (const scope of Object.keys(receipts)) {
    const data = await scopeComparison(scope);
    rows.push(...data.rows);
    scopes[scope] = data.result;
    sources[scope] = data.sources;
  }
  assert.equal(new Set(rows.map(r => r.seriesId)).size, 215);
  assert.equal(rows.length, 215);
  const targeted = rows.filter(r => r.targeted), other = rows.filter(r => !r.targeted);
  assert.equal(targeted.length, 113);
  const editions = Object.fromEntries([...new Set(rows.map(r => r.edition))].map(id => [id, compare(rows.filter(r => r.edition === id))]));
  const report = { format: 'bo3-gap-paired-comparison-v1', developmentOnly: true, prospective: false, activated: false,
    codeSha256: sha(await readFile(new URL(import.meta.url))), sources,
    all: compare(rows), targeted: compare(targeted), other: compare(other), scopes, editions, rows };
  const bytes = JSON.stringify(report, null, 2) + '\n';
  if (mode === 'build') await writeFile(reportPath, bytes, { flag: 'wx' });
  else assert.equal(await readFile(reportPath, 'utf8'), bytes);
  console.log(mode, sha(bytes));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await run(process.argv[2]);
