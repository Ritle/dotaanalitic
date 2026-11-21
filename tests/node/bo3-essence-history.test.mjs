import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { rawRecordedBy } from '../../tools/research/bo3-essence-history.mjs';

const candidate = { syncedAtUs: '90' };
const fact = { fetchedAtUs: '88', recordedAtUs: '100', eventAtUs: null, knownAtUs: null };
const map = { startedAtUs: '40', completedAtUs: '80', fetchedAtUs: '88', factClocks: [fact] };

test('local evidence can arrive at selection, map completion must precede it', () => {
  assert(rawRecordedBy(map, candidate, 100n));
  assert(!rawRecordedBy({ ...map, completedAtUs: '100' }, candidate, 100n));
  assert(!rawRecordedBy(map, { syncedAtUs: '101' }, 100n));
});

test('missing or late recording and future known time cannot establish local availability', () => {
  for (const change of [{ recordedAtUs: null }, { fetchedAtUs: null }, { recordedAtUs: '101' }, { knownAtUs: '101' }]) {
    assert(!rawRecordedBy({ ...map, factClocks: [{ ...fact, ...change }] }, candidate, 100n));
  }
  assert(!rawRecordedBy({ ...map, factClocks: [] }, candidate, 100n));
});

test('ten distinct verified accounts in BO3 orientation, whole target excluded and shared maps counted once', async () => {
  const evidence = name => readFile(new URL('../../docs/evidence/s3-09-essence-' + name + '.json', import.meta.url)).then(JSON.parse);
  const [result, source] = await Promise.all([evidence('history'), evidence('prematch')]);
  const { players } = result;
  const forbidden = new Set([...result.unconfirmedBySelection, ...source.input.listing.mapIds]);
  assert.equal(players.length, 10);
  assert.equal(new Set(players.map(p => p.accountId)).size, 10);
  assert.equal(new Set(players.map(p => p.playerId)).size, 10);
  for (const [i,p] of players.entries()) {
    assert.equal(p.teamId, i < 5 ? '2706' : '14304');
    const team = source.input.local.teams.find(t => t.providerTeamId === p.providerTeamId);
    assert(team.lineup.some(m => m.playerId === p.playerId && m.accountId === p.accountId));
    assert.equal(new Set(p.mapIds).size, p.maps);
    assert(p.maps >= result.minimum && p.mapIds.every(id => !forbidden.has(id)));
  }
  assert.equal(new Set(players.flatMap(p => p.mapIds)).size, result.distinctSelectedPlayerMaps);
  assert.equal(result.historyStatusAtInventoryCutoff, 'ready');
  assert.equal(result.verificationAtOrBeforeSelectionInThisInventory, 0);
  assert.equal(result.issuedBo3Forecasts, 0);
  assert.equal(result.independentSeries, 0);
});
