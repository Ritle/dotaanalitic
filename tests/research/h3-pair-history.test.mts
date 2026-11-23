import assert from 'node:assert/strict';
import test from 'node:test';
import {beforePatch, countWhole, indexDraft} from '../../tools/research/audit-h3-pair-history.mts';

const cutoff = 10000000000000n;
const first = cutoff - 90n * 86400000000n;
const a = [1, 2, 3, 4, 5], b = [6, 7, 8, 9, 10];
function draft(matchId: string, seriesId: string | null, start: bigint, end: bigint) {
  return indexDraft({matchId, seriesId, startedAtUs: String(start), completedAtUs: String(end),
    canonicalPatchId: null, knownAtUs: null,
    players: [...a, ...b].map((heroId, i) => ({heroId, slot: i < 5 ? i : 128 + i - 5})).reverse()});
}
test('counts prior observations once per target pair with either orientation of the map', () => {
  const rows = [draft('1', '8', first, cutoff-1n), draft('2', '8', first+1n, cutoff-1n)];
  for (const [x, y] of [[a,b], [b,a]]) {
    assert.deepEqual(beforePatch(rows,'9','7',cutoff,x,y), {priorMaps: 2, allyA: 10, allyB: 10, enemy: 25});
  }
  assert.deepEqual(beforePatch(rows,'9','7',cutoff,[1,2,6,7,11],[3,4,8,9,12]),
    {priorMaps: 2, allyA: 2, allyB: 2, enemy: 8});
});
test('excludes own map, series, unknown series, old starts and unfinished maps', () => {
  const rows = [draft('9','8', first,cutoff-1n), draft('1','7',first,cutoff-1n),
    draft('2',null,first,cutoff-1n), draft('3','8',first-1n,cutoff-1n),
    draft('4','8',first,cutoff), draft('5','8',cutoff+1n,cutoff+3n)];
  assert.deepEqual(beforePatch(rows,'9','7',cutoff,a,b), {priorMaps: 0, allyA: 0, allyB: 0, enemy: 0});
  assert.equal(beforePatch([draft('3','8',first,cutoff-1n)],'9',null,cutoff,a,b).priorMaps, 0);
});
test('counts every known member including a history-only sibling for series closure', () => {
  assert.deepEqual(countWhole(new Set(['1','2','3']), new Map([['s',new Set(['1','2'])],['t',new Set(['3','4'])]])),
    {maps: 3, wholeObservedSeries: 1, mapsInWholeSeries: 2});
});
