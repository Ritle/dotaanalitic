import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { coverage } from '../../tools/research/bo3-2026-archive-coverage.mjs';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';

test('previously excluded, metadata-only and observed records remain distinguishable', () => {
  const result = coverage(new Set(['10','11','12']),new Set(['11','13','13']),new Set(['10','11']));
  assert.deepEqual(result,{known:4,observed:2,alreadyExcluded:2,newExclusions:['13'],onlyMetadataOutsideLedger:['12']});
});

test('a PandaScore result cannot exclude an OpenDota series with the same number', () => {
  const panda = '["pandascore","90"]', od = '["opendota","90"]';
  assert.deepEqual(coverage(new Set([od]),new Set([panda]),new Set([od])).newExclusions,[panda]);
});

test('the prospective plan pins the ledger containing precisely the old and newly observed IDs', async () => {
  const read = path => readFile(new URL('../../'+path,import.meta.url));
  const plan = JSON.parse(await read('tools/research/bo3-direct-esl-registration-plan-r4.json'));
  const ledgerBytes = await read(plan.exposure.inventory.path);
  assert.equal(sha(ledgerBytes),plan.exposure.inventory.sha256);
  const ledger = JSON.parse(ledgerBytes);
  const files = {};
  for (const [path,hash] of Object.entries(ledger.sources)) {
    const bytes = await read(path);
    assert.equal(sha(bytes),hash);
    files[JSON.parse(bytes).format] = JSON.parse(bytes);
  }
  const previous = files['series-exposure-review-v1'];
  const report = files['bo3-2026-archive-coverage-v1'];
  for (const [key,delta] of [['mapIds',report.addedMaps],['seriesKeys',report.addedSeries]]) {
    assert.deepEqual(ledger[key],[...new Set([...previous[key],...delta])].sort());
  }
  assert.equal(report.editions.length,15);
  assert.equal(report.blast.pandaScoreEditionId,'11187');
  assert.equal(report.blast.series.observed,3);
  assert.equal(report.editions.find(e=>e.leagueId==='20486').valveWinnerMaps,121);
  assert.equal(ledger.completeGlobalInventory,false);
  assert.equal(ledger.registrationAllowed,false);
});
