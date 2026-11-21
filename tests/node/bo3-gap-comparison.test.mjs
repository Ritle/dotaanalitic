import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { compare } from '../../tools/research/bo3-gap-comparison.mjs';

test('paired BO3 metrics count changed favorites, retain ties and use the five registered bins', () => {
  const result = compare([
    { before: 0.4, after: 0.6, teamAWon: true },
    { before: 0.8, after: 0.5, teamAWon: false },
    { before: 0.2, after: 0.2, teamAWon: false },
  ]);
  assert.equal(result.changed, 2);
  assert.equal(result.flipped, 1);
  assert.equal(result.before.correct, 1);
  assert.equal(result.after.correct, 2);
  assert.equal(result.after.accuracyN, 2);
  assert.equal(result.after.ties, 1);
  assert(result.delta.brier < 0 && result.delta.logLoss < 0);
  assert.deepEqual(result.before.reliability.map(b => b.n), [0,1,1,0,1]);
  assert(Math.abs(result.before.ece - (0.2 + 0.6 + 0.8) / 3) < 1e-12);
  assert.equal(result.before.reliability[0].observedWinRate, null);
});

test('identical snapshots have zero deltas and empty cohorts keep undefined rates', () => {
  const result = compare([{ before: 0.75, after: 0.75, teamAWon: true }]);
  assert(Object.values(result.delta).every(d => d === 0));
  assert.equal(result.changed, 0);
  const empty = compare([]);
  for (const field of ['accuracy','brier','logLoss','ece','absoluteMeanBias']) assert.equal(empty.delta[field], null);
});

test('development report retains every registered series and both import-defined groups', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-' + name + '.json', import.meta.url)));
  const report = await load('bo3-gap-comparison');
  assert(report.developmentOnly && !report.activated && !report.prospective);
  assert.equal(new Set(report.rows.map(r => r.seriesId)).size, 215);
  for (const scope of ['wallachia','four-edition']) {
    const registration = await load(scope + '-bo3-registration');
    const receipt = await load('bo3-gap-import-' + scope);
    const selected = report.rows.filter(r => r.scope === scope);
    const targeted = new Set(receipt.uses.map(u => u.series));
    assert.deepEqual(selected.map(r => r.seriesId), registration.rows.filter(r => r.included).map(r => r.seriesId));
    assert(selected.every(r => r.targeted === targeted.has(r.seriesId)));
    assert.deepEqual(compare(selected), report.scopes[scope]);
  }
  assert.deepEqual(compare(report.rows), report.all);
  for (const [key, flag, n] of [['targeted',true,113],['other',false,102]]) {
    const group = report.rows.filter(r => r.targeted === flag);
    assert.equal(group.length, n);
    assert.deepEqual(compare(group), report[key]);
  }
});
