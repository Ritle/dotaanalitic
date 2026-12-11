import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {mergeExclusions, saveExclusionIntake} from '../../tools/research/receive-dl30-h2-exclusions.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const baseline = {mapIds: ['9007199254740993', '2'], openDotaSeriesIds: ['11'], pandaScoreMeetingIds: ['11']};
const bytes = Buffer.from(JSON.stringify(baseline));
const reservation = {data: {baselineSha256: sha(bytes), registryRevisions: ['a']}};
const snapshot = {observedAt: '2026-12-11T16:30:00.000Z', revisions: ['a', 'b'],
  inventory: {mapIds: ['2', '3'], openDotaSeriesIds: ['12'], pandaScoreMeetingIds: ['12']}};

test('preserves both inventories, large decimal IDs and provider namespaces', () => {
  const merged = mergeExclusions(reservation, bytes, snapshot);
  assert.deepEqual(merged, {mapIds: ['2', '3', '9007199254740993'],
    openDotaSeriesIds: ['11', '12'], pandaScoreMeetingIds: ['11', '12']});
  assert.throws(() => mergeExclusions(reservation, Buffer.from('{}'), snapshot), /baseline_digest_mismatch/);
  assert.throws(() => mergeExclusions(reservation, bytes, {...snapshot, revisions: ['b']}),
    /registered_exposure_revision_missing/);
  const bad = structuredClone(snapshot);
  bad.inventory.mapIds.push(9007199254740992);
  assert.throws(() => mergeExclusions(reservation, bytes, bad), /invalid_decimal_id/);
});

test('missing r4 creates no partial inventory; ready inventory is immutable and replayable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'h2-intake-'));
  try {
    const pending = {status: 'awaiting_r4', baselineSha256: sha(bytes), snapshot, inventory: null};
    assert.equal((await saveExclusionIntake(pending, directory)).status, 'awaiting_r4');
    assert.deepEqual(await readdir(directory), []);
    const ready = {...pending, status: 'exclusions_ready', inventory: mergeExclusions(reservation, bytes, snapshot)};
    const receipt = await saveExclusionIntake(ready, directory);
    assert.deepEqual(await saveExclusionIntake(ready, directory), receipt);
    assert.equal(sha(await readFile(receipt.output)), receipt.sha256);
    assert.deepEqual(JSON.parse(await readFile(receipt.output)), ready.inventory);
    const retained = await readFile(join(directory, receipt.snapshotSha256 + '.snapshot.json'));
    assert.equal(sha(retained), receipt.snapshotSha256);
    assert.deepEqual(JSON.parse(retained), snapshot);
    await writeFile(receipt.output, '{}');
    await assert.rejects(saveExclusionIntake(ready, directory), /swiss_final_archive_conflict/);
  } finally { await rm(directory, {recursive: true, force: true}); }
});
