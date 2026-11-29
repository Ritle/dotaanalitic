import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compareFive} from '../../tools/research/bo5-blast-ix-lineup-check.mjs';

const expected = ['1', '2', '3', '4', '5'];
const dire = accounts => accounts.map((accountId, index) => ({slot: 128 + index, accountId}));

test('identifies all five matches regardless of slot order within the roster', () => {
  const result = compareFive(expected, dire([...expected].reverse()), 128);
  assert.equal(result.status, 'exact');
  assert.deepEqual(result.matched, expected);
  assert.equal(result.minimumAbsent, 0);
});

test('reports a replacement separately from an unknown account', () => {
  const result = compareFive(expected, dire(['1', '2', null, '4', '6']), 128);
  assert.equal(result.status, 'different');
  assert.deepEqual(result.expectedNotObserved, ['3', '5']);
  assert.deepEqual(result.unexpected, ['6']);
  assert.deepEqual(result.unknownSlots, [130]);
  assert.equal(result.minimumAbsent, 1);
  assert.equal(compareFive(expected, dire(['1', '2', null, '4', '5']), 128).status, 'incomplete');
});

test('rejects malformed sides and duplicate accounts', () => {
  assert.throws(() => compareFive(expected, dire(expected), 0), /slots/);
  assert.throws(() => compareFive(expected, dire(['1', '1', '3', '4', '5']), 128), /identities/);
});
