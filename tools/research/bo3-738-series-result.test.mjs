import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreVerifiedBo3} from './bo3-738-series-result.mjs';

const first = {radiant: '12', dire: '34', radiant_win: false};
const swap = {radiant: '34', dire: '12', radiant_win: false};

test('series result follows the team through side swaps', () => {
  assert.deepEqual(scoreVerifiedBo3([first, swap, swap]), {
    teams: ['12', '34'], score: [2, 1], teamAWon: true,
  });
  assert.deepEqual(scoreVerifiedBo3([first, {...swap, radiant_win: true}]).score, [0, 2]);
});

test('unfinished series and extra maps after the deciding win are invalid', () => {
  assert.throws(() => scoreVerifiedBo3([first, swap]), /unfinished/);
  assert.throws(() => scoreVerifiedBo3([first, first, swap]), /decisive/);
});

test('unknown outcome or team change cannot supply a label', () => {
  assert.throws(() => scoreVerifiedBo3([first, {...swap, radiant_win: null}]));
  assert.throws(() => scoreVerifiedBo3([first, {...swap, radiant: '56'}]));
});
