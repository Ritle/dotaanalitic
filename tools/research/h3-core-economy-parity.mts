import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {infer, sigmoid, type Model} from './player-hero-inference.mts';

const {models, vectors}: {models: Record<string, Model>; vectors: number[][]} = JSON.parse(readFileSync(0, 'utf8'));
const model = models.H2_with_core_economy!;
const order = ['eloLogit', 'observedHeroPracticeLog90Delta', 'sideLaneGoldContrast600ShrunkPer1000', 'sideLaneXpContrast600ShrunkPer1000'];
assert.deepEqual(model.featureOrder, order);
assert(model.status === 'fitted' && model.intercept === 0);
assert(model.coefficients.length === order.length && model.coefficients.every(Number.isFinite));
const t = model.calibration.temperature;
assert(model.calibration.status === 'fitted' && t !== null && t > 0.250001 && t < 3.999999);
const scores = vectors.map(v => {
  assert(v.length === order.length && v.every(Number.isFinite));
  const h2 = infer(models.H2!, 'H2', {eloLogit: v[0]!, observedHeroPracticeLog90Delta: v[1]!});
  const z = v.reduce((sum, value, i) => sum + value * model.coefficients[i]!, 0);
  return [h2.rawProbability, h2.calibratedProbability, sigmoid(z), sigmoid(z / t)];
});
process.stdout.write(JSON.stringify(scores));
