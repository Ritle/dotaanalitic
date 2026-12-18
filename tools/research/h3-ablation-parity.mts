/** Raw development parity for the frozen input subsets. No exported model. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sigmoid} from './player-hero-inference.mts';

const {order, probes, models}: {
  order: string[];
  probes: number[][];
  models: {name: string; columns: number[]; weights: number[]}[];
} = JSON.parse(readFileSync(0, 'utf8'));
assert.deepEqual(order, [
  'eloLogit', 'observedHeroPracticeLog90Delta', 'allySynergyDelta', 'enemyMatchupDelta',
  'shorterGameMinutesDelta', 'killsPer10MinutesDelta',
]);
const extras: Record<string, number[]> = {
  H2: [], ally: [2], enemy: [3], tempo: [4], kills: [5], pairs: [2, 3], pace: [4, 5],
  noAlly: [3, 4, 5], noEnemy: [2, 4, 5], noTempo: [2, 3, 5], noKills: [2, 3, 4], H3: [2, 3, 4, 5],
};
assert(probes.every(row => row.length === order.length && row.every(Number.isFinite)));
assert.deepEqual(models.map(m => m.name), Array.from({length: 3}, () => Object.keys(extras)).flat());
const scores = models.map(({name, columns, weights}) => {
  assert.deepEqual(columns, [0, 1, ...extras[name]!]);
  assert(weights.length === columns.length && weights.every(Number.isFinite));
  return probes.map(x => sigmoid(columns.reduce((sum, col, i) => sum + weights[i]! * x[col]!, 0)));
});
process.stdout.write(JSON.stringify(scores));
