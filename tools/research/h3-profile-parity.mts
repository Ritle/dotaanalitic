import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {infer, sigmoid, type Model} from './player-hero-inference.mts';

// Research only. The Python evaluator compares these probabilities to its fitted estimator.
const data: {order: string[]; models: Record<string, Model>; vectors: number[][]} =
  JSON.parse(readFileSync(0, 'utf8'));
assert.deepEqual(data.order, ['eloLogit', 'observedHeroPracticeLog90Delta', 'moveSpeedDeltaPer10', 'attackRangeDeltaPer100']);
const augmented = data.models.H2_with_two_client_features!;
assert.deepEqual(augmented.featureOrder, data.order);
assert.equal(augmented.status, 'fitted');
assert.equal(augmented.intercept, 0);
assert.equal(augmented.coefficients.length, 4);
assert(augmented.coefficients.every(Number.isFinite));
const temperature = augmented.calibration.temperature;
assert(augmented.calibration.status === 'fitted' && temperature !== null && temperature > 0.250001 && temperature < 3.999999);
const predictions = data.vectors.map(values => {
  assert(values.length === 4 && values.every(Number.isFinite));
  const h2 = infer(data.models.H2!, 'H2', {eloLogit: values[0]!, observedHeroPracticeLog90Delta: values[1]!});
  const logit = values.reduce((sum, x, i) => sum + x * augmented.coefficients[i]!, 0);
  return [h2.rawProbability, h2.calibratedProbability, sigmoid(logit), sigmoid(logit / temperature)];
});
process.stdout.write(JSON.stringify(predictions));
