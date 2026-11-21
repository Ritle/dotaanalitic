import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pairedUpper, summary } from '../../tools/research/bo3-final-direct-quality.mjs';

async function evidence(name, expected) {
  const bytes = await readFile(new URL('../../docs/evidence/s3-09-' + name + '.json', import.meta.url));
  if (expected) assert.equal(createHash('sha256').update(bytes).digest('hex'), expected);
  return JSON.parse(bytes);
}

test('neutral estimates have nullable accuracy and zero paired loss differences for any labels', async () => {
  const rules = JSON.parse(await readFile(new URL('../../tools/research/series-validation-policy.json', import.meta.url))).evaluation;
  const rows = [true, true, false].map((teamAWon,i) => ({ seriesId: String(i+1), teamAWon, probability: 0.5 }));
  const results = summary(rows);
  assert.equal(results.direct.accuracy, null);
  assert.equal(results.favorite.ece, null);
  assert.equal(results.direct.brier, 0.25);
  assert.equal(results.direct.ties, 3);
  const upper = pairedUpper(rows, rules);
  assert.equal(upper.deltaBrier, 0); assert.equal(upper.deltaLogLoss, 0);
  assert.throws(() => pairedUpper([rows[0], rows[0]], rules));
});

test('all three cohorts, winners and reported scores reconcile against the frozen evidence', async () => {
  const report = await evidence('bo3-final-direct-quality');
  const coverage = await evidence('bo3-wallachia-final-coverage', report.coverageHash);
  const earlier = await evidence('bo3-freshness-series-transform', report.earlierHash);
  const originals = new Set(earlier.rows.map(r => r.seriesId));
  const byId = new Map(report.rows.map(r => [r.seriesId, r]));
  assert.equal(byId.size, report.rows.length);
  assert.equal(report.evaluated + report.excluded.length, coverage.denominator);
  for (const m of coverage.rows) {
    if (m.status === 'history_ready') assert.equal(byId.get(m.seriesId).featureSha256, m.fingerprint);
    else assert(!byId.has(m.seriesId));
  }
  for (const [scope, hash] of Object.entries(report.terminalHashes)) {
    const terminal = await evidence(scope + '-bo3-terminal-assessment', hash);
    for (const label of terminal.labels) {
      const row = byId.get(label.seriesId);
      assert.equal(label.status, 'verified');
      assert(BigInt(row.canonicalA) < BigInt(row.canonicalB));
      assert.equal(row.teamAWon, label.maps.filter(m => m.winner === row.teamAId).length === 2);
      assert.equal(row.probability, 1 / (1 + 10 ** (-row.eloDifference / 400)));
    }
  }
  assert.deepEqual([report.all.direct.n, report.original.direct.n, report.restored.direct.n], [215,199,16]);
  for (const [s, rows] of [[report.all,report.rows], [report.original,report.rows.filter(r => originals.has(r.seriesId))],
    [report.restored,report.rows.filter(r => !originals.has(r.seriesId))]]) {
    assert.equal(s.direct.correct, rows.filter(r => r.probability !== 0.5 && (r.probability > 0.5) === r.teamAWon).length);
    const brier = rows.reduce((sum,r) => sum + (r.probability - Number(r.teamAWon)) ** 2,0) / rows.length;
    const loss = rows.reduce((sum,r) => sum - Math.log(r.teamAWon ? r.probability : 1 - r.probability),0) / rows.length;
    assert(Math.abs(s.direct.brier - brier) < 1e-12);
    assert(Math.abs(s.direct.logLoss - loss) < 1e-12);
    assert.equal(s.constant.accuracy, null);
    assert.equal(s.favorite.n, s.direct.accuracyN);
  }
  assert.equal(report.previousOnOriginal.correct, earlier.assessment.map.correct);
  assert.deepEqual([report.independent, report.prospective, report.activated], [false,false,false]);
});
