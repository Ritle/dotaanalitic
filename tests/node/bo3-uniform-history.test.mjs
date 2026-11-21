import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { allowedMaps, earlierMaps, preStartEvidence } from '../../tools/research/bo3-uniform-history.mjs';

test('whole edition, all series siblings, target IDs and unknown leagues stay outside history', () => {
  const maps = ['1','2','3','4','5','6'].map(matchId => ({ matchId, seriesKey: 'opendota:' + matchId }));
  const metadata = ['10','20','20','20',null].map((leagueId,i) => ({ matchId: String(i+1), leagueId }));
  const reserved = { editions: new Set(['10']), series: new Set(['opendota:2']), maps: new Set(['3']) };
  assert.deepEqual(allowedMaps(maps, metadata, reserved), [maps[3]]);
});

test('history excludes ongoing maps and both exact cutoff boundaries at microsecond resolution', () => {
  const map = (start, end) => ({ startedAtUs: String(start), completedAtUs: String(end) });
  const prior = map(90,99);
  assert.deepEqual(earlierMaps([prior,map(93,100),map(99,101),map(100,110)], '100'), [prior]);
});

test('pre-start evidence requires a frozen decision, an available inventory and a sourced lineup', () => {
  const s = { cutoffAtUs: '100', lineup: { basis: 'expected', selectedAtUs: '80', source: 'fixture', revision: '1' } };
  assert(preStartEvidence(s, '90', '90'));
  assert(!preStartEvidence(s, '90', null));
  assert(!preStartEvidence(s, '95', '90'));
  assert(!preStartEvidence(s, '70', '79'));
  assert(!preStartEvidence(s, '90', '100'));
  for (const change of [{ basis: 'actual_lineup_reconstructed' }, { source: '' }, { revision: '' }]) {
    assert(!preStartEvidence({ ...s, lineup: { ...s.lineup, ...change } }, '80', '90'));
  }
});

test('the common inventory audit accounts for every registered series exactly once', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-' + name + '.json', import.meta.url)));
  const r = await load('bo3-uniform-history');
  const registrations = await Promise.all(['wallachia','four-edition'].map(s => load(s + '-bo3-registration')));
  const entries = registrations.flatMap(x => x.rows);
  assert.deepEqual(r.rows.map(x => x.seriesId).sort(), entries.map(x => x.seriesId).sort());
  assert.equal(new Set(r.rows.map(x => x.seriesId)).size, 268);
  const t = r.totals;
  assert.equal(t.identityBlocked + t.historyShort + t.conditionalHistoryReady, t.selectedScenarios);
  assert.equal(t.selectedScenarios, entries.filter(x => x.included).length);
  assert.equal(t.missingScenario + t.selectedScenarios, t.allSeries);
  assert.equal(t.preStartReady, 0);
  for (const row of r.rows) {
    if (row.status === 'history_ready') assert(row.minimumMaps >= 5 && !row.short.length && !row.identityIssues.length);
    if (row.status === 'insufficient_history') assert(row.minimumMaps < 5 && row.short.length);
    assert(!Object.hasOwn(row,'teamAWon') && !Object.hasOwn(row,'probability'));
  }
});
