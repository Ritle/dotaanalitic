import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { accountEvidence } from '../../tools/research/bo3-freshness-coverage.mjs';

test('missing identity leaves eligible history unknown; verified zero stays zero', () => {
  const proof = { externalAccountId: '10', observationId: 'proof:2' };
  const ctx = { ids: new Map([['10', '2']]), history: { identities: [proof] }, maps: [] };
  assert.deepEqual(accountEvidence(ctx, {}, '11'), { playerId: null, claims: [], eligibleMapIds: null });
  const feature = { teamA: [{ accountId: '10', playerId: '2', maps: 0, identityProofIds: ['proof:2'] }],
    teamB: [], history: { usedMatchIds: [] } };
  assert.deepEqual(accountEvidence(ctx, { feature }, '10'), { playerId: '2', claims: [proof], eligibleMapIds: [] });
});

test('all registered meetings reconcile against the two frozen cohorts with prior fingerprints preserved', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-' + name + '.json', import.meta.url)));
  const [coverage, prior, actual, wallachia, four] = await Promise.all(
    ['bo3-freshness-coverage', 'bo3-queue-coverage', 'bo3-freshness-actual', 'wallachia-bo3-registration',
      'four-edition-bo3-registration'].map(load));
  const rows = new Map(coverage.rows.map(r => [r.seriesId, r]));
  assert.equal(rows.size, 268);
  assert.equal(coverage.rows.length, rows.size);
  for (const registered of [...wallachia.rows, ...four.rows]) {
    const r = rows.get(registered.seriesId);
    assert.equal(r.edition, registered.edition);
    assert.equal(r.status === 'no_registered_scenario', !registered.included);
  }
  for (const r of prior.rows) assert.equal(rows.get(r.seriesId).before, r.full.status);
  for (const r of actual.rows) assert.equal(rows.get(r.seriesId).fingerprint, r.featureSha256);
  assert.equal(coverage.registered, 215);
  assert.equal(coverage.ready + coverage.historyShort + coverage.identityBlocked, coverage.registered);
  const heldMaps = new Set([...wallachia.rows, ...four.rows].flatMap(r => r.mapIds));
  const archiveMaps = new Set(), unlinked = new Set();
  for (const r of coverage.rows.filter(r => r.blockers)) {
    for (const p of r.blockers) {
      assert(p.archive.claims.some(c => c.status === 'verified' && c.externalAccountId === p.accountId && c.evidenceRef));
      assert.equal(new Set(p.archive.eligibleMapIds).size, p.archive.eligibleMapIds.length);
      for (const id of p.archive.eligibleMapIds) {
        assert(!heldMaps.has(id));
        archiveMaps.add(id);
      }
      if (p.current.playerId) assert(p.current.eligibleMapIds.length < coverage.minimumMapsPerPlayer);
      else {
        assert.equal(p.current.eligibleMapIds, null);
        unlinked.add(p.accountId);
      }
    }
  }
  assert.deepEqual([coverage.ready, coverage.identityBlocked, coverage.historyShort, unlinked.size, archiveMaps.size],
    [199, 11, 5, 5, 27]);
});
