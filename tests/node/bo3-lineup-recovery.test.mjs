import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

async function load(name) {
  const file = new URL('../../docs/evidence/s3-09-bo3-' + name + '.json', import.meta.url);
  const bytes = await readFile(file);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), data: JSON.parse(bytes) };
}

test('recovery receipts match the archived maps and the five target accounts exactly', async () => {
  const [prior, imported] = await Promise.all(['freshness-coverage','lineup-recovery-import'].map(load));
  const receipt = imported.data;
  assert.equal(receipt.coverageHash, prior.sha256);
  const blocked = prior.data.rows.flatMap(r => r.blockers ?? []);
  const ids = new Set(blocked.flatMap(p => p.archive.eligibleMapIds));
  assert.equal(receipt.maps.length, ids.size);
  assert.deepEqual(new Set(receipt.maps.map(m => m.id)), ids);
  const targets = new Set(blocked.filter(p => !p.current.playerId).map(p => p.accountId));
  assert.deepEqual(new Set(receipt.profiles.filter(p => p.target).map(p => p.id)), targets);
  assert.equal(receipt.duplicatesVerified, ids.size);
  // Two previously stored maps in series 1052981 gained verified identities.
  assert.equal(receipt.history.maps - receipt.baseline.maps, ids.size + 2);
  assert.equal(new Set(receipt.profiles.map(p => p.id)).size, receipt.profiles.length);
  for (const p of receipt.profiles) {
    assert.equal(p.repeat, 'already_applied');
    assert(p.evidenceRef.endsWith('payload-sha256:' + p.payloadSha256 + ';account:' + p.id));
  }
  assert.equal(receipt.stable.artifacts, receipt.sourceBeforeAndAfter.artifacts);
  assert.equal(receipt.stable.predictions, receipt.sourceBeforeAndAfter.predictions);
});

test('every original series is counted once, preserving holdouts and the minimum map requirement', async () => {
  const [prior, imported, measured] = await Promise.all(['freshness-coverage','lineup-recovery-import','lineup-recovery-coverage'].map(load));
  const result = measured.data, byId = new Map(result.rows.map(r => [r.seriesId, r]));
  assert.equal(byId.size, result.rows.length);
  assert.equal(byId.size, prior.data.denominator);
  assert.equal(result.importSha256, imported.sha256);
  let ready = 0, recovered = 0;
  for (const old of prior.data.rows) {
    const r = byId.get(old.seriesId);
    assert.equal(r.before, old.status);
    assert.equal(r.edition, old.edition);
    if (old.status === 'no_registered_scenario') {
      assert.equal(r.status, old.status);
      continue;
    }
    assert.equal(r.cutoffAtUs, old.cutoffAtUs);
    if (r.status === 'history_ready') {
      assert(r.minimumMaps >= prior.data.minimumMapsPerPlayer);
      assert.deepEqual(r.blockers, []);
      assert.match(r.fingerprint, /^[a-f0-9]{64}$/);
      ready++;
      if (old.status !== 'history_ready') recovered++;
    }
  }
  assert.equal(ready, result.ready);
  assert.equal(recovered, result.recovered);
  assert.deepEqual([ready, recovered, result.lost], [212, 13, 0]);
  const short = result.rows.filter(r => r.status === 'insufficient_history');
  assert.equal(short.length, 3);
  for (const r of short) {
    assert.deepEqual(r.blockers, ['1150772339']);
    assert.equal(r.minimumMaps, 1);
  }
  assert.equal(result.targetSeriesScored, 0);
  assert.equal(result.preStartReady, 0);
  assert.equal(result.activated, false);
});
