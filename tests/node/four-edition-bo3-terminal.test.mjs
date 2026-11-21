import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { assess } from '../../tools/research/four-edition-bo3-assessment.mjs';

const evidence = new URL('../../docs/evidence/s3-09-four-edition-bo3-', import.meta.url).href;
const reg = JSON.parse(await readFile(new URL(evidence + 'registration.json')));
const reportBytes = await readFile(new URL(evidence + 'terminal-assessment.json'));
const report = JSON.parse(reportBytes);

test('terminal decision replays exactly once per verified series from the registered probabilities', () => {
  assert.equal(createHash('sha256').update(reportBytes).digest('hex'),
    '161a902439c91955e308b1f0bba7786935b2e4fd1158474023e5699513af8211');
  assert.deepEqual(assess(reg, report.labels), report.assessment);
  assert.deepEqual(Object.keys(report.assessment.checks).filter(k => !report.assessment.checks[k]),
    ['bias', 'eceUpper95', 'constantBaseline', 'mapBaseline']);
});

test('unverified series reduce coverage, and a different candidate cannot reuse the registered decision', () => {
  const missing = [...report.labels];
  missing[0] = { seriesId: missing[0].seriesId, status: 'unavailable' };
  const reduced = assess(reg, missing);
  assert.equal(reduced.model.n, 103);
  assert.equal(reduced.coverage, 103 / 130);
  assert.equal(reduced.checks.coverage, false);
  const altered = structuredClone(reg);
  const row = altered.rows.find(r => r.included && r.probabilities.candidate !== r.probabilities.map);
  row.probabilities.candidate = row.probabilities.map;
  assert.throws(() => assess(altered, report.labels));
  assert.throws(() => assess(reg, missing.slice(1)));
});
