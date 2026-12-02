import assert from 'node:assert/strict';
import test from 'node:test';
import { commonOpponents, evaluateCoverage, summarize } from '../../tools/research/bo3-common-opponent-coverage.mjs';

const A = '1/2/3/4/5';
const B = '11/12/13/14/15';
const C = '21/22/23/24/25';
const changedC = '21/22/23/24/26';
const target = { id: 'target', keys: [A, B], cutoff: '10000000000000001' };
const series = (id, keys, overrides = {}) => ({
  id, keys, league: 'other', end: '10000000000000000', ...overrides,
  get winner() { throw new Error('Outcome accessed'); }
});
const history = [series('a1', [C, A]), series('b1', [B, C]), series('a2', [A, C])];
const expected = [{ opponentKey: C, priorSeriesA: ['a1', 'a2'], priorSeriesB: ['b1'] }];

test('uses exact third five once and retains unique witness IDs on both sides', () => {
  assert.deepEqual(commonOpponents(target, [...history, history[0], series('ab', [A, B])]), expected);
});
test('swapping targets exchanges the two sets of witnesses', () => {
  assert.deepEqual(commonOpponents({ ...target, keys: [B, A] }, history), [
    { opponentKey: C, priorSeriesA: ['b1'], priorSeriesB: ['a1', 'a2'] }
  ]);
});
test('a replacement on either the target or opponent breaks an exact match', () => {
  assert.deepEqual(commonOpponents(target, [history[0], series('b', [B, changedC])]), []);
  assert.deepEqual(commonOpponents(target, [history[0], series('b', ['11/12/13/14/16', C])]), []);
});
test('only completed series strictly before cutoff qualify, including one microsecond before', () => {
  for (const end of [target.cutoff, '10000000000000002']) {
    assert.deepEqual(commonOpponents(target, [history[0], series('b', [B, C], { end })]), []);
  }
  assert.deepEqual(commonOpponents(target, history), expected);
});
test('excludes every held edition and the target series itself', () => {
  for (const league of ['19696', '19719', '19785']) {
    assert.deepEqual(commonOpponents(target, [history[0], series('b', [B, C], { league })]), []);
  }
  assert.deepEqual(commonOpponents(target, [history[0], series(target.id, [B, C])]), []);
});
test('empty history or two direct meetings supply no common third opponent', () => {
  assert.deepEqual(commonOpponents(target, []), []);
  assert.deepEqual(commonOpponents(target, [series('ab', [A, B]), series('ba', [B, A])]), []);
});
test('a different panel excludes all its own editions from both sides', () => {
  const subset = [history[0], series('b1', [B, C], { league: 'held-2025' })];
  assert.deepEqual(commonOpponents(target, subset, new Set(['held-2025'])), []);
  assert.equal(commonOpponents(target, subset, new Set(['elsewhere'])).length, 1);
});
test('counts the same third five only once across covered targets and retains uncovered targets', () => {
  assert.deepEqual(summarize([expected, [], expected].map(commonOpponents => ({ commonOpponents }))), {
    targets: 3, withCommonOpponent: 2, distinctCommonFives: 1
  });
});
test('rejects unpinned history before starting the calculation', () => {
  assert.throws(() => evaluateCoverage(Buffer.from('{}')), /Unexpected history SHA-256/);
});
