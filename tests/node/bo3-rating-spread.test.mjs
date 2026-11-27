import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluateFold, fitWeight, lineupSummary} from '../../tools/research/bo3-rating-spread.mjs';

const windows = new Map([['old', {start: 0n, end: 10n}], ['new', {start: 20n, end: 30n}]]);
const old = {seriesId: '1', edition: 'old', cutoffAtUs: '5', meanDifference: 10, spreadDifference: 30, teamAWon: true};
const recent = {...old, seriesId: '2', edition: 'new', cutoffAtUs: '20'};
const swap = row => ({...row, meanDifference: -row.meanDifference, spreadDifference: -row.spreadDifference, teamAWon: !row.teamAWon});

test('the whole five determines population deviation, independent of slot order and location', () => {
  const ratings = [10, 11, 12, 13, 14];
  assert.deepEqual(lineupSummary(ratings), {mean: 12, sd: Math.sqrt(2)});
  assert.deepEqual(lineupSummary(ratings.toReversed()), lineupSummary(ratings));
  assert.equal(lineupSummary(ratings.map(x => x + 1000)).sd, Math.sqrt(2));
  assert.equal(lineupSummary(Array(5).fill(1500)).sd, 0);
  for (const input of [[], ratings.slice(1), [...ratings, 1], [1, 2, 3, 4, NaN]]) {
    assert.throws(() => lineupSummary(input));
  }
});

test('fit can reward or penalize spread, and selects zero when predictions tie', () => {
  assert.equal(fitWeight([old]), 1);
  assert.equal(fitWeight([{...old, teamAWon: false}]), -1);
  assert.equal(fitWeight([{...old, spreadDifference: 0}]), 0);
});

test('future labels cannot change the weight and swapping both sides preserves the scores', () => {
  const result = evaluateFold([old], [recent], windows);
  assert.equal(evaluateFold([old], [{...recent, teamAWon: false}], windows).weight, result.weight);
  const swapped = evaluateFold([swap(old)], [swap(recent)], windows);
  assert.equal(result.weight, swapped.weight);
  for (const metric of ['brier', 'logLoss', 'correct']) {
    assert(Math.abs(result.candidate[metric] - swapped.candidate[metric]) < 1e-12);
  }
});

test('folds reject repeated IDs, mixed editions, overlapping tournaments and out-of-window cutoffs', () => {
  assert.throws(() => evaluateFold([old], [{...recent, seriesId: old.seriesId}], windows));
  assert.throws(() => evaluateFold([old], [recent, old], windows));
  assert.throws(() => evaluateFold([old], [recent], new Map([...windows, ['old', {start: 0n, end: 20n}]])));
  assert.throws(() => evaluateFold([old], [{...recent, cutoffAtUs: '30'}], windows));
});
