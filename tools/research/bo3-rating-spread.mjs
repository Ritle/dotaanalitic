import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {editionWindows} from './bo3-elo-calibration.mjs';
import {evaluate} from './bo3-five-replay.mjs';
import {baselineSha} from './bo3-fresh-history-scope.mjs';
import {sha} from './bo3-premier-details.mjs';

export function lineupSummary(ratings) {
  assert(ratings.length === 5 && ratings.every(Number.isFinite), 'expected five finite ratings');
  const mean = ratings.reduce((sum, x) => sum + x, 0) / 5;
  const variance = ratings.reduce((sum, x) => sum + (x - mean) ** 2, 0) / 5;
  return {mean, sd: Math.sqrt(variance)};
}

function probability(row, weight) {
  return eloLink(row.meanDifference + weight * row.spreadDifference);
}

function metrics(rows, weight) {
  const forecasts = rows.map(row => ({probability: probability(row, weight), teamAWon: row.teamAWon}));
  const {n, correct, ties, brier, logLoss} = forecastMetrics(forecasts);
  return {n, correct, ties, brier, logLoss};
}

export function fitWeight(training) {
  assert(training.length > 0);
  // Visit zero and then negative/positive pairs in the registered tie-break order.
  const weights = [0];
  for (let i = 1; i <= 10; i++) weights.push(-i / 10, i / 10);
  let bestWeight = 0;
  let bestLoss = Infinity;
  for (const weight of weights) {
    const {logLoss} = metrics(training, weight);
    if (logLoss < bestLoss) {
      bestWeight = weight;
      bestLoss = logLoss;
    }
  }
  return bestWeight;
}

export function evaluateFold(training, later, windows) {
  assert(training.length && later.length);
  const edition = later[0].edition;
  const trainingEditions = [...new Set(training.map(row => row.edition))];
  assert(!trainingEditions.includes(edition) && later.every(row => row.edition === edition));
  const rows = [...training, ...later];
  assert.equal(new Set(rows.map(row => row.seriesId)).size, rows.length, 'repeated series');
  for (const row of rows) {
    const {start, end} = windows.get(row.edition);
    const cutoff = BigInt(row.cutoffAtUs);
    assert(start <= cutoff && cutoff < end, 'cutoff outside tournament');
  }
  assert(trainingEditions.every(id => windows.get(id).end < windows.get(edition).start), 'overlapping tournaments');
  const weight = fitWeight(training);
  const baseline = metrics(later, 0);
  const candidate = metrics(later, weight);
  return {edition, trainingEditions, trainingN: training.length, weight, baseline, candidate,
    improved: candidate.brier < baseline.brier && candidate.logLoss < baseline.logLoss};
}

export async function study() {
  const features = new Map();
  const replay = await evaluate(undefined, (id, ratingsA, ratingsB) => {
    assert(!features.has(id));
    const a = lineupSummary(ratingsA);
    const b = lineupSummary(ratingsB);
    features.set(id, {a, b, meanDifference: a.mean - b.mean, spreadDifference: a.sd - b.sd});
  });
  assert.equal(sha(JSON.stringify(replay, null, 2) + '\n'), baselineSha, 'changed baseline replay');
  const eligible = replay.rows.filter(row => row.after !== null);
  assert.equal(eligible.length, features.size);
  const rows = eligible.map(({seriesId, edition, cutoffAtUs, teamAWon, after}) => {
    const row = {seriesId, edition, cutoffAtUs, ...features.get(seriesId)};
    assert.equal(probability(row, 0), after, 'baseline probability mismatch');
    return {...row, baselineProbability: after, teamAWon};
  });
  const windows = await editionWindows();
  const groups = ['19696', '19785', '19719'].map(id => rows.filter(row => row.edition === id));
  assert.deepEqual(groups.map(group => group.length), [73, 14, 56]);
  const folds = groups.slice(1).map((later, i) => evaluateFold(groups.slice(0, i + 1).flat(), later, windows));
  const byEdition = new Map(folds.map(fold => [fold.edition, fold]));
  for (const row of rows) {
    const fold = byEdition.get(row.edition);
    row.forwardProbability = fold ? probability(row, fold.weight) : null;
  }
  const excluded = replay.rows.filter(row => row.after === null).map(({seriesId, edition, reasons}) => ({seriesId, edition, reasons}));
  return {format: 'bo3-rating-spread-v1', registration: 'd93a726', purpose: 'development_only',
    independent: false, deployable: false, baselineSha, availability: replay.availability,
    trainingOnly: {edition: groups[0][0].edition, baseline: metrics(groups[0], 0)},
    folds, passedDevelopmentRule: folds.every(fold => fold.improved), excluded, rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out, ...extra] = process.argv.slice(2);
  assert(out && !extra.length, 'expected a new output path');
  const result = await study();
  const bytes = JSON.stringify(result) + '\n';
  await writeFile(out, bytes, {flag: 'wx'});
  console.log(JSON.stringify({folds: result.folds, sha256: sha(bytes)}));
}
