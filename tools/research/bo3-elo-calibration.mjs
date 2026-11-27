import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned, sha} from './bo3-premier-details.mjs';

const editions = ['19696', '19785', '19719'];
const inputs = {
  replay: '9f221676fe1f813e5c79b66c10934968fb903ccabd33195979df989ab93579ea',
  coverage: '5f8097f19895773c03c5924b91aebddaa0a8d77f7cdcd2d0ed300f11fd1761a7',
  valveCalendar: 'b4dbfcfcc82b4b66b12b45afde44e0da6ffed08eb30bf0c1588fcb7eb52341aa',
};

function logit(p) {
  assert(Number.isFinite(p) && p > 0 && p < 1, 'expected probability inside (0, 1)');
  return Math.log(p) - Math.log1p(-p);
}
const sigmoid = x => 1 / (1 + Math.exp(-x));

export function calibrated(p, slope) {
  const x = logit(p);
  assert(slope >= 0.05 && slope <= 1);
  return slope === 1 ? p : sigmoid(slope * x);
}

export function fitSlope(training) {
  assert(training.length > 0);
  const observations = training.map(({probability, teamAWon}) => {
    assert.equal(typeof teamAWon, 'boolean');
    return {x: logit(probability), y: Number(teamAWon)};
  });
  const derivative = s => observations.reduce((sum, {x, y}) => sum + x * (sigmoid(s * x) - y), 0);
  let lo = 0.05, hi = 1;
  if (derivative(hi) <= 0) return hi;
  if (derivative(lo) >= 0) return lo;
  for (let i = 0; i < 64; i++) {
    const middle = (lo + hi) / 2;
    if (derivative(middle) < 0) lo = middle;
    else hi = middle;
  }
  return (lo + hi) / 2;
}

function summary(rows, transform) {
  const predictions = rows.map(row => ({probability: transform(row.probability), teamAWon: row.teamAWon}));
  const {reliability, ...metrics} = forecastMetrics(predictions);
  const favorites = predictions.filter(row => row.probability !== 0.5).map(({probability, teamAWon}) =>
    ({probability: Math.max(probability, 1 - probability), teamAWon: (probability > 0.5) === teamAWon}));
  const favoriteBins = forecastMetrics(favorites).reliability.filter(bin => bin.lower >= 0.5);
  return {...metrics, favoriteBins};
}

export function evaluateFold(training, evaluation) {
  assert(evaluation.length > 0);
  assert(new Set([...training, ...evaluation].map(r => r.seriesId)).size === training.length + evaluation.length);
  const trainingEditions = [...new Set(training.map(r => r.edition))];
  const edition = evaluation[0].edition;
  assert(evaluation.every(r => r.edition === edition) && !trainingEditions.includes(edition));
  const firstCutoff = evaluation.reduce((t, r) => BigInt(r.cutoffAtUs) < t ? BigInt(r.cutoffAtUs) : t,
    BigInt(evaluation[0].cutoffAtUs));
  assert(training.every(r => BigInt(r.editionEndUs) < firstCutoff), 'overlapping tournaments');
  const slope = fitSlope(training);
  const baseline = summary(evaluation, p => p);
  const candidate = summary(evaluation, p => calibrated(p, slope));
  assert(evaluation.every(r => Math.sign(r.probability - 0.5) === Math.sign(calibrated(r.probability, slope) - 0.5)));
  return {trainingEditions, trainingN: training.length, edition, slope, baseline, candidate,
    bothImproved: candidate.brier < baseline.brier && candidate.logLoss < baseline.logLoss};
}

export async function editionWindows() {
  const bytes = await readFile('docs/evidence/s3-09-calibration-replication-valve.json.gz');
  assert.equal(sha(bytes), inputs.valveCalendar);
  const calendar = JSON.parse(gunzipSync(bytes));
  return new Map(editions.map(edition => {
    const {info} = JSON.parse(calendar[edition].body);
    assert.equal(String(info.league_id), edition);
    return [edition, {start: BigInt(info.start_timestamp) * 1000000n, end: BigInt(info.end_timestamp) * 1000000n}];
  }));
}

export async function study() {
  const replay = await pinned('docs/evidence/s3-09-bo3-premier-replay.json', inputs.replay);
  const coverage = await pinned('docs/evidence/s3-09-bo3-pair-coverage.json', inputs.coverage);
  assert.equal(coverage.baselineSha256, inputs.replay);
  const windows = await editionWindows();
  const bySeries = new Map(coverage.rows.map(r => [r.seriesId, r]));
  assert.equal(bySeries.size, 144);
  assert.equal(coverage.rows.length, bySeries.size);
  assert.equal(replay.rows.length, bySeries.size);
  const rows = [], excluded = [];
  for (const {seriesId, edition, after, teamAWon, reasons} of replay.rows) {
    const source = bySeries.get(seriesId);
    assert.equal(source?.edition, edition);
    bySeries.delete(seriesId);
    assert(editions.includes(edition));
    if (after === null) {
      assert.equal(source.coverage, null);
      assert.deepEqual(source.reasons, reasons);
      excluded.push({seriesId, edition, reasons});
      continue;
    }
    logit(after);
    assert.equal(typeof teamAWon, 'boolean');
    const cutoffAtUs = source.coverage.cutoffAtUs;
    const {start, end} = windows.get(edition);
    assert(start <= BigInt(cutoffAtUs) && BigInt(cutoffAtUs) < end);
    rows.push({seriesId, edition, probability: after, teamAWon, cutoffAtUs, editionEndUs: end.toString()});
  }
  const groups = editions.map(id => rows.filter(r => r.edition === id));
  assert.deepEqual(groups.map(g => g.length), [69, 14, 55]);
  const folds = groups.slice(1).map((group, i) => evaluateFold(groups.slice(0, i + 1).flat(), group));
  return {format: 'bo3-elo-shrinkage-v1', registration: 'e7ad69b', inputs, purpose: 'development_only',
    independent: false, deployable: false, availability: replay.availability, played: replay.rows.length,
    scored: rows.length, excluded, allBaseline: summary(rows, p => p), folds, primaryEdition: editions[2],
    passedDevelopmentRule: folds[1].bothImproved};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out, ...extra] = process.argv.slice(2);
  assert(out && !extra.length);
  await writeFile(out, JSON.stringify(await study(), null, 2) + '\n', {flag: 'wx'});
}
