import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

async function evidence(name) {
  const bytes = await readFile(new URL('../../docs/evidence/s3-09-bo3-' + name + '.json', import.meta.url));
  return { data: JSON.parse(bytes), hash: createHash('sha256').update(bytes).digest('hex') };
}

test('all four archived maps finish before every affected series, repeats preserve database counts', async () => {
  const { data: receipt } = await evidence('wallachia-final-import');
  const ids = receipt.mapEvidence.map(m => m.matchId).sort();
  assert.deepEqual(ids, ['8143334361','8143798704','8145248822','8145363518']);
  assert.equal(receipt.accountId, '1150772339');
  assert.equal(receipt.duplicatesVerified, ids.length);
  assert.equal(receipt.after.maps - receipt.before.maps, ids.length);
  for (const k of ['claims','players','artifacts','predictions']) assert.equal(receipt.after[k], receipt.before[k]);
  for (const s of receipt.priorHistory) {
    assert.deepEqual(s.before, ['8138566223']);
    assert.deepEqual(s.archived, [...s.before, ...ids].sort());
    for (const m of receipt.mapEvidence) {
      assert(BigInt(m.startedAtUs) < BigInt(m.completedAtUs));
      assert(BigInt(m.completedAtUs) < BigInt(s.cutoffAtUs));
    }
  }
});

test('coverage reconciles every prior series, preserves 53 exclusions and traces the three recovered lineups', async () => {
  const [previous, receipt, report] = await Promise.all(
    ['lineup-recovery-coverage','wallachia-final-import','wallachia-final-coverage'].map(evidence));
  assert.equal(report.data.receiptSha256, receipt.hash);
  assert.equal(report.data.previousHash, previous.hash);
  assert.equal(receipt.data.previousHash, previous.hash);
  const rows = new Map(report.data.rows.map(r => [r.seriesId, r]));
  assert.equal(rows.size, report.data.rows.length);
  assert.equal(rows.size, previous.data.rows.length);
  const restored = [];
  for (const old of previous.data.rows) {
    const r = rows.get(old.seriesId);
    assert.equal(r.edition, old.edition);
    assert.equal(r.before, old.status);
    if (old.status === 'no_registered_scenario') {
      assert.equal(r.status, old.status);
      continue;
    }
    assert.equal(r.cutoffAtUs, old.cutoffAtUs);
    assert.equal(r.status, 'history_ready');
    assert(r.minimumMaps >= 5);
    assert.deepEqual(r.blockers, []);
    if (old.status === 'insufficient_history') {
      restored.push(r.seriesId);
      assert.deepEqual(r.playerHistory, receipt.data.priorHistory.find(s => s.seriesId === r.seriesId).archived);
    }
  }
  assert.deepEqual(restored.sort(), ['956060','956489','956687']);
  const { denominator, registered, baselineReady, ready, recovered, lost, preStartReady, activated, targetSeriesScored } = report.data;
  assert.deepEqual([denominator, registered, baselineReady, ready, recovered, lost], [268, 215, 212, 215, 3, 0]);
  assert.deepEqual([preStartReady, activated, targetSeriesScored], [0, false, 0]);
});
