import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { orientations, stability } from '../../tools/research/bo3-queue-calibration.mjs';

test('favorite calibration is invariant to exchanging team labels and skips only exact ties', () => {
  const rows = [[0.25, false], [0.625, false], [0.5, true], [0, false], [1, true]].map(
    ([after, teamAWon]) => ({ after, teamAWon }));
  const a = orientations(rows, 'after');
  const swapped = orientations(rows.map(r => ({ after: 1 - r.after, teamAWon: !r.teamAWon })), 'after');
  assert.deepEqual(a.favorite, swapped.favorite);
  assert.deepEqual(a.favoriteWhenB, swapped.favoriteWhenA);
  assert.equal(a.teamA.n, 5); assert.equal(a.favorite.n, 4); assert.equal(a.ties, 1);
  assert.equal(a.favorite.wins, 3); assert.equal(a.favorite.bins.at(-1).wins, 2);
  assert.equal(a.favorite.bins[0].meanProbability, null);
  assert.equal(orientations([{ after: 0.5, teamAWon: false }], 'after').favorite.ece, null);
});

test('bands include their lower edge, signed errors in different bands do not cancel in ECE', () => {
  const a = orientations([{ after: 0.6, teamAWon: true }, { after: 0.7, teamAWon: false }], 'after').favorite;
  assert.deepEqual(a.bins.map(b => b.n), [0, 1, 1, 0, 0]);
  assert(Math.abs(a.signedBias - 0.15) < 1e-12);
  assert(Math.abs(a.ece - 0.55) < 1e-12);
});

test('omissions hold out all rows of one edition and preserve the paired probabilities', () => {
  const rows = [1, 2, 3].map((v, i) => ({
    seriesId: String(v), edition: i < 2 ? 'x' : 'y', before: 0.125, after: 0.75, teamAWon: i < 2 }));
  const { omissions } = stability(rows);
  assert.deepEqual(omissions.map(r => [r.omittedEdition, r.omittedCount, r.n, r.after.favorite.wins]), [['x', 2, 1, 0], ['y', 1, 2, 2]]);
  assert.equal(omissions[0].before.favorite.wins, 1);
  assert.throws(() => stability([...rows, rows[0]]));
});

test('the frozen report covers all 199 forecasts and all seven omissions', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-queue-' + name + '.json', import.meta.url)));
  const quality = await load('quality'), report = await load('calibration');
  assert.deepEqual(stability(quality.rows), { pooled: report.pooled, omissions: report.omissions });
  assert.equal(report.denominator, report.pooled.n + report.excluded);
  assert.deepEqual(report.omissions.map(o => o.omittedEdition), Object.keys(quality.editions).sort());
  for (const r of report.omissions) {
    assert.equal(r.omittedCount + r.n, report.pooled.n);
    assert.equal(r.omittedCount, quality.editions[r.omittedEdition].after.n);
  }
});
