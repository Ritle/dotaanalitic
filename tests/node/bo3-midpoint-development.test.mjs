import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { compare, midpointProbability } from '../../tools/research/bo3-midpoint-development.mjs';

test('midpoint preserves side symmetry, ties and equal weights', () => {
  for (const p of [0, 0.1, 0.25, 0.5, 0.9, 1]) {
    const iid = p ** 3 + 3 * p ** 2 * (1 - p);
    assert(Math.abs(midpointProbability(p) - (iid + p) / 2) < 1e-14);
    assert(Math.abs(midpointProbability(p) + midpointProbability(1 - p) - 1) < 1e-14);
  }
  assert.throws(() => midpointProbability(NaN));
});

test('unavailable history, duplicate series and sibling maps', () => {
  const row = { seriesKey: 'a', mapIds: ['1','2'], eloDifference: null, reasons: ['INSUFFICIENT_PLAYER_HISTORY'], teamAWon: false };
  assert.equal(compare([row]).midpoint.brier, null);
  assert.throws(() => compare([row, row]), /duplicate series/);
  assert.throws(() => compare([row, { ...row, seriesKey: 'b' }]), /overlapping maps/);
});

test('archived development replay uses one decision per complete BO3', async () => {
  const report = JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-midpoint-development.json', import.meta.url)));
  assert.deepEqual(compare(report.rows), report.models);
  assert.equal(report.rows.length, 30);
  assert.equal(report.models.midpoint.n, 28);
  assert.equal(report.models.midpoint.correct, 18);
  assert(report.models.midpoint.ece < report.models.series.ece);
  assert(report.models.midpoint.logLoss > report.models.series.logLoss);
});
