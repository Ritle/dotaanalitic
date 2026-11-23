import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {infer, sigmoid, type Model} from './player-hero-inference.mts';

const {models, vectors}: {models: Record<string, Model>; vectors: number[][]} =
  JSON.parse(readFileSync(0, 'utf8'));
const role = models.H2_with_role_practice!;
assert.deepEqual(role.featureOrder, ['eloLogit', 'observedHeroPracticeLog90Delta', 'observedExpectedRolePracticeLog90Delta']);
assert(role.status === 'fitted' && role.intercept === 0 && role.coefficients.length === 3 && role.coefficients.every(Number.isFinite));
const t = role.calibration.temperature;
assert(role.calibration.status === 'fitted' && t !== null && t > 0.250001 && t < 3.999999);
const result = vectors.map(v => {
  assert(v.length === 3 && v.every(Number.isFinite));
  const base = infer(models.H2!, 'H2', {eloLogit: v[0]!, observedHeroPracticeLog90Delta: v[1]!});
  const z = v.reduce((sum, x, i) => sum + x * role.coefficients[i]!, 0);
  return [base.rawProbability, base.calibratedProbability, sigmoid(z), sigmoid(z / t)];
});
process.stdout.write(JSON.stringify(result));
