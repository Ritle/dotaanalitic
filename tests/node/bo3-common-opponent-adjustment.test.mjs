import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreCommonOpponents } from '../../tools/research/bo3-common-opponent-adjustment.mjs';
import { commonOpponents } from '../../tools/research/bo3-common-opponent-coverage.mjs';

const prior = (id, keys, winner, end = '9') => ({ id, keys, teams: keys, winner, end, league: 'previous' });
function forecast(history, probability = 0.5, keys = ['A', 'B']) {
  const target = { id: 'target', keys, cutoff: '10' };
  target.commonOpponents = commonOpponents(target, history);
  return scoreCommonOpponents(target, new Map(history.map(row => [row.id, row])), probability);
}
const pair = [prior('1', ['C', 'A'], 'A'), prior('2', ['B', 'C'], 'C')];

test('one distinct opponent contributes once across repeated or reversed series', () => {
  const { adjusted, opponents } = forecast([...pair, prior('3', ['A', 'C'], 'A'), pair[0]]);
  assert.equal(adjusted, 0.55);
  assert.equal(opponents.length, 1);
  assert.deepEqual(opponents[0], { opponentKey: 'C', priorSeriesA: ['1', '3'], priorSeriesB: ['2'], winsA: 2, winsB: 0 });
});
test('compares within-opponent win rates, weights distinct opponents equally', () => {
  const history = [...pair, prior('3', ['A', 'C'], 'C'), prior('4', ['A', 'D'], 'D'), prior('5', ['B', 'D'], 'B')];
  assert.equal(forecast(history).adjusted, 0.475);
});
test('neutral, missing, held-edition and at-cutoff evidence leave the control intact', () => {
  for (const history of [[], [pair[0]], [pair[0], { ...pair[1], end: '10' }],
    [pair[0], { ...pair[1], league: '19719' }], [pair[0], { ...pair[1], winner: 'B' }]]) {
    assert.equal(forecast(history, 0.7).adjusted, 0.7);
  }
});
test('bounded symmetric probability for exchanged target sides, including extreme controls', () => {
  for (const p of [0, 0.01, 0.3, 0.5, 0.99, 1]) {
    const forward = forecast(pair, p).adjusted;
    const reverse = forecast(pair, 1 - p, ['B', 'A']).adjusted;
    assert(forward >= 0 && forward <= 1 && Math.abs(forward - p) <= 0.05 + Number.EPSILON);
    assert(Math.abs(1 - forward - reverse) < 1e-14);
  }
});
