import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {developmentPanel, scoreVerifiedBO3Lineups} from '../../tools/research/bo3-player-history-contract.mjs';

function lineup(first, rating, completedMaps) {
  return Array.from({length: 5}, (_, i) => ({
    accountId: String(first + i), playerId: String(100 + first + i), rating, completedMaps
  }));
}

test('one player with five previous maps contributes half his rating deviation', () => {
  const a = lineup(1, 1500, 100);
  const b = lineup(6, 1500, 100);
  a[0] = {...a[0], rating: 1900, completedMaps: 5};
  assert.equal(scoreVerifiedBO3Lineups(a, b), 1 / (1 + 10 ** (-40 / 400)));
  a[0].completedMaps = 15;
  assert.equal(scoreVerifiedBO3Lineups(a, b), 1 / (1 + 10 ** (-60 / 400)));
});

test('identical strength gives a tie, reversing teams complements the score, slot order is immaterial', () => {
  const a = lineup(1, 1500, 18);
  const b = lineup(6, 1500, 6);
  assert.equal(scoreVerifiedBO3Lineups(a, b), 0.5);
  a[4].rating = 1351;
  b[0].rating = 1723;
  const p = scoreVerifiedBO3Lineups(a, b);
  assert.equal(scoreVerifiedBO3Lineups(a.toReversed(), b.toReversed()), p);
  assert.ok(Math.abs(p + scoreVerifiedBO3Lineups(b, a) - 1) < 1e-14);
});

test('minimum coverage applies to each of the ten players', () => {
  const a = lineup(1, 1600, 100);
  const b = lineup(6, 1400, 5);
  for (const n of [4, 0]) {
    b[4].completedMaps = n;
    assert.equal(scoreVerifiedBO3Lineups(a, b), null);
  }
});

test('individual history can reverse the order of the two unadjusted lineup means', () => {
  const a = lineup(1, 1500, 5);
  const b = lineup(6, 1560, 100);
  a[0].rating = 1900; // A averages 1580 before weighting and 1540 after.
  assert.ok(scoreVerifiedBO3Lineups(a, b) < 0.5);
});

test('malformed snapshots and duplicate accounts or players fail closed', () => {
  const a = lineup(1, 1500, 5);
  const b = lineup(6, 1500, 5);
  assert.throws(() => scoreVerifiedBO3Lineups(a.slice(1), b), /five-player/);
  for (const fields of [{accountId: a[0].accountId}, {playerId: a[3].playerId}, {accountId: '01'},
    {rating: NaN}, {completedMaps: 2.5}, {completedMaps: -1}]) {
    assert.throws(() => scoreVerifiedBO3Lineups(a, [{...b[0], ...fields}, ...b.slice(1)]));
  }
});

test('the frozen development panel has the declared edition coverage and denominator', async () => {
  const bytes = await readFile(new URL('../../' + developmentPanel.path, import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), developmentPanel.sha256);
  const panel = JSON.parse(bytes);
  assert.equal(panel.purpose, 'development_only');
  assert.equal(panel.independent, false);
  assert.equal(panel.rows.length, developmentPanel.played);
  assert.equal(new Set(panel.rows.map(r => r.seriesId)).size, panel.rows.length);
  const counts = {};
  for (const row of panel.rows.filter(row => row.after !== null)) counts[row.edition] = (counts[row.edition] ?? 0) + 1;
  assert.deepEqual(counts, developmentPanel.scoredByEdition);
});
