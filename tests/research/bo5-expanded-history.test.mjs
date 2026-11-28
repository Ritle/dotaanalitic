import assert from 'node:assert/strict';
import test from 'node:test';
import {compare} from '../../tools/research/bo5-expanded-history.mjs';

const row = (id, seriesProbability) => ({id, teamAId:'1', teamBId:'2', teamAWon:true,
  firstMap:'10' + id, start:'2025-05-01T00:00:00.000Z', seriesProbability});

test('pairs identical meetings despite a changed row order and separates coverage transitions', () => {
  const before = [row('1', 0.4), row('2', null), row('3', 0.7), row('4', null)];
  const after = [row('3', null), row('4', null), row('2', 0.2), row('1', 0.6)];
  const comparison = compare(before, after);
  assert.equal(comparison.paired.previous.n, 1);
  assert.equal(comparison.paired.previous.correct, 0);
  assert.equal(comparison.paired.current.correct, 1);
  assert.equal(comparison.paired.changedFavorites, 1);
  assert.deepEqual(comparison.gained.ids, ['2']);
  assert.deepEqual(comparison.lost.ids, ['3']);
  assert.deepEqual(comparison.unavailable, ['4']);
  assert.equal(compare([], []).paired.current.brier, null);
});

test('rejects relabelled, reoriented, duplicated or missing targets', () => {
  const a = row('1', 0.51), b = row('2', 0.6);
  for (const patch of [{teamAWon:false}, {teamAId:'2', teamBId:'1'}, {start:'later'}, {firstMap:'11'}]) {
    assert.throws(() => compare([a], [{...a, ...patch}]));
  }
  for (const bad of [[a], [a, a], [a, row('3', 0.6)]]) assert.throws(() => compare([a, b], bad));
});
