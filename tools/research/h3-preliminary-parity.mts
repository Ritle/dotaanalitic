/** In-memory raw development scores only. No registry, calibration or artifact export. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sigmoid} from './player-hero-inference.mts';

const {order, coefficients, vectors}: {
  order: string[];
  coefficients: number[][];
  vectors: number[][];
} = JSON.parse(readFileSync(0, 'utf8'));
assert.deepEqual(order, [
  'eloLogit', 'observedHeroPracticeLog90Delta', 'allySynergyDelta', 'enemyMatchupDelta',
  'shorterGameMinutesDelta', 'killsPer10MinutesDelta', 'moveSpeedDeltaPer10', 'attackRangeDeltaPer100',
  'controlHeroCountDelta', 'initiationHeroCountDelta', 'burstHeroCountDelta', 'durabilityHeroCountDelta',
  'escapeHeroCountDelta', 'pushHeroCountDelta',
]);
assert.deepEqual(coefficients.map(row => row.length), [2, 6, 14]);
assert(coefficients.every(row => row.every(Number.isFinite)));
const scores = vectors.map(x => {
  assert(x.length === order.length && x.every(Number.isFinite));
  return coefficients.map(weights => sigmoid(weights.reduce((sum, w, i) => sum + w * x[i]!, 0)));
});
process.stdout.write(JSON.stringify(scores));
