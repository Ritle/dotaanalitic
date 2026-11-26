import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {calibrated, evaluateFold, fitSlope, study} from '../../tools/research/bo3-elo-calibration.mjs';

const prior = Array.from({length: 4}, (_, i) => ({
  seriesId: String(i), edition: 'early', editionEndUs: '99', probability: 0.9, teamAWon: i < 3,
}));
const later = {seriesId: '4', edition: 'late', cutoffAtUs: '100', probability: 0.8, teamAWon: true};

test('bounded log loss optimum, symmetric probabilities and exact identity', () => {
  const slope = fitSlope(prior);
  assert(Math.abs(slope - 0.5) < 1e-12);
  assert(Math.abs(calibrated(0.9, slope) - 0.75) < 1e-12);
  assert(Math.abs(calibrated(0.1, slope) + calibrated(0.9, slope) - 1) < 1e-12);
  assert.equal(calibrated(0.5, slope), 0.5);
  assert.equal(fitSlope(prior.map(r => ({...r, teamAWon: false}))), 0.05);
  assert.equal(fitSlope(prior.slice(0, 3)), 1);
  assert.equal(calibrated(0.61, 1), 0.61);
  assert.throws(() => fitSlope([]));
  assert.throws(() => calibrated(null, slope));
});

test('held-out outcomes affect scores only, keeping ties outside favorite bins', () => {
  const tie = {...later, seriesId: '5', probability: 0.5};
  const right = evaluateFold(prior, [later, tie]);
  const wrong = evaluateFold(prior, [{...later, teamAWon: false}, tie]);
  assert.equal(right.slope, wrong.slope);
  assert.equal(right.bothImproved, false);
  assert.equal(wrong.bothImproved, true);
  assert.equal(right.candidate.ties, 1);
  assert.equal(right.candidate.favoriteBins.reduce((n, bin) => n + bin.n, 0), 1);
  assert.equal(right.baseline.favoriteBins.find(b => b.lower === 0.8).n, 1);
  assert.equal(right.baseline.favoriteBins[0].observedWinRate, null);
  const identity = evaluateFold(prior.slice(0, 3), [later]);
  assert.deepEqual(identity.baseline, identity.candidate);
  assert.equal(identity.bothImproved, false);
});

test('rejects a shared series, mixed or overlapping tournaments, and the cutoff boundary', () => {
  assert.throws(() => evaluateFold(prior, [{...later, seriesId: '0'}]));
  assert.throws(() => evaluateFold(prior, [{...later, edition: 'early'}]));
  assert.throws(() => evaluateFold(prior, [later, {...later, seriesId: '5', edition: 'extra'}]));
  assert.throws(() => evaluateFold(prior, [{...later, cutoffAtUs: '99'}]), /overlapping/);
});

test('frozen development files reproduce the published report and all six omissions', async () => {
  const result = await study();
  const expected = await readFile('docs/evidence/s3-09-bo3-elo-calibration.json', 'utf8');
  assert.equal(JSON.stringify(result, null, 2) + '\n', expected);
  assert.equal(result.excluded.length, 6);
  assert.deepEqual(result.folds.map(f => [f.trainingN, f.baseline.n]), [[69, 14], [83, 55]]);
  assert.equal(result.deployable, false);
});
