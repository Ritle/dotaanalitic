import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { diagnose } from '../../tools/research/bo3-calibration-diagnostic.mjs';

test('common favorite bands use the original probability, preserve swaps and separate ties', () => {
  const rows = [
    { map: 0.6, midpoint: 0.62, series: 0.64, teamAWon: true },
    { map: 0.4, midpoint: 0.38, series: 0.36, teamAWon: false },
    { map: 0.5, midpoint: 0.5, series: 0.5, teamAWon: false },
  ];
  const { favoriteBands, models } = diagnose(rows);
  assert.deepEqual(favoriteBands.map(b => b.n), [0, 2, 0, 0, 0]);
  assert.equal(favoriteBands[1].wins, 2);
  assert.equal(favoriteBands[1].meanConfidence.series, 0.64);
  assert.equal(favoriteBands[0].observedRate, null);
  assert.equal(models.midpoint.correct, 2);
  assert.equal(models.midpoint.ties, 1);
  assert.deepEqual(models.map.calibration.map(b => b.n), [0, 0, 2, 1, 0]);
  assert.equal(diagnose([]).models.series.ece, null);
});

test('all eight editions partition the pooled counts and reproduce pooled scoring losses', async () => {
  const file = new URL('../../docs/evidence/s3-09-bo3-calibration-diagnostic.json', import.meta.url);
  const { pooled, cohorts, byEdition, independent, deployable } = JSON.parse(await readFile(file));
  assert.equal(independent, false);
  assert.equal(deployable, false);
  assert.deepEqual(Object.values(cohorts).map(c => c.n), [28, 111, 104]);
  const editions = Object.values(byEdition);
  assert.equal(editions.length, 8);
  assert.equal(editions.reduce((sum, e) => sum + e.n, 0), 243);
  for (const [k, scores] of Object.entries(pooled.models)) {
    assert.equal(scores.correct, 143);
    assert.equal(scores.calibration.reduce((sum, b) => sum + b.n, 0), pooled.n);
    for (const metric of ['brier', 'logLoss', 'signedBias']) {
      const weighted = editions.reduce((sum, e) => sum + e.n * e.models[k][metric], 0) / pooled.n;
      assert(Math.abs(weighted - scores[metric]) < 1e-12);
    }
  }
  assert.deepEqual(pooled.favoriteBands.map(b => [b.n, b.wins]), [[126,69],[72,42],[38,27],[7,5],[0,0]]);
});
