import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned, sha} from './bo3-premier-details.mjs';
import {bracketReplay} from './bo5-bracket-only.mjs';

const parent = ['.tools/s3-09-bo5-archive-bracket-only.json',
  'b6979e0d09b8e43bca8cdfc8da79066bad1eac589d5e47f4908d55dc7d54fe31'];

export function compareStages(frozen, clocks) {
  const byId = new Map(frozen.map(row => [row.series, row]));
  return bracketReplay(frozen, clocks).map(row => {
    const original = byId.get(row.series);
    assert.deepEqual(row.stageTraining.toSorted(), original.training.toSorted());
    assert(Math.abs(row.bracketOnly - original.probability) < 1e-14, 'frozen stage probability changed');

    const upperWins = row.training.filter(id => byId.get(id).upperWon).length;
    // An empty or evenly split history has an exact neutral forecast.
    const pooled = upperWins * 2 === row.training.length ? 0.5 : row.probabilities.pooled;
    return {series:row.series, edition:row.edition, group:row.group, stage:row.stage, start:row.start,
      upperWon:row.upperWon, stageTraining:row.stageTraining, pooledTraining:row.training,
      byStage:original.probability, pooled};
  });
}

export function stageSummary(rows) {
  function score(method) {
    const metrics = forecastMetrics(rows.map(row => ({probability:row[method], teamAWon:row.upperWon})));
    const upperPicks = rows.filter(row => row[method] > 0.5).length;
    return {n:metrics.n, upperPicks, lowerPicks:metrics.accuracyN - upperPicks,
      correct:metrics.correct, picks:metrics.accuracyN, ties:metrics.ties, brier:metrics.brier, logLoss:metrics.logLoss};
  }
  const changed = rows.filter(row => Math.sign(row.byStage - 0.5) !== Math.sign(row.pooled - 0.5));
  return {byStage:score('byStage'), pooled:score('pooled'), changedPicks:changed.map(row => row.series)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out, ...extra] = process.argv.slice(2);
  assert(out && !extra.length, 'expected a new output path');
  const archive = await pinned(...parent);
  assert(archive.format === 'bo5-archive-bracket-only-v1' && archive.penalty === 4 &&
    archive.independent === false && archive.deployable === false);
  const rows = compareStages(archive.rows, archive.clocks);
  const main = rows.filter(row => row.stage === 'main');
  const qualifier = rows.filter(row => row.stage === 'qualifier');
  assert(main.length === 22 && qualifier.length === 6 && rows.length === 28);
  const report = {format:'bo5-archive-stage-pooling-v1', registration:'2a7c349', independent:false,
    deployable:false, parent, penalty:archive.penalty, all:stageSummary(rows),
    main:stageSummary(main), qualifier:stageSummary(qualifier), rows};
  const bytes = JSON.stringify(report, null, 2) + '\n';
  await writeFile(out, bytes, {flag:'wx'});
  console.log(sha(bytes));
}
