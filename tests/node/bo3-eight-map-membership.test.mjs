import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { replay } from '../../tools/research/bo3-eight-map-membership.mjs';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';

const read = path=>readFile(new URL('../../'+path,import.meta.url));
const prefix = 'docs/evidence/s3-09-';
const saved = JSON.parse(await read(prefix+'eight-map-membership.json'));

test('five archived brackets and the complete metadata query reproduce all eight membership links',async()=>{
  const {report,ledger,updatedPlan} = await replay(saved.capturedAt);
  assert.deepEqual(report,saved);
  assert.equal(report.editions.reduce((n,e)=>n+e.observedWinnerMaps,0),783);
  assert.deepEqual(report.links.map(m=>m.bestOf).sort(),[2,2,3,3,3,3,3,3]);
  assert(report.links.every(m=>m.directOpenDotaSeriesId===null && m.seriesInParent &&
    m.otherMaps.length>0 && m.otherMaps.every(s=>s.inParent)));
  const bytes = await read(updatedPlan.exposure.inventory.path);
  assert.deepEqual(JSON.parse(bytes),ledger);
  assert.equal(sha(bytes),updatedPlan.exposure.inventory.sha256);
  assert.deepEqual(JSON.parse(await read('tools/research/bo3-direct-esl-registration-plan-r5.json')),updatedPlan);
});

test('four observed maps with conflicting scores extend the exclusions without adding test series',async()=>{
  const old = JSON.parse(await read(prefix+'series-exposure-review-r7.json'));
  const current = JSON.parse(await read(prefix+'series-exposure-review-r8.json'));
  const extra = saved.extraMaps.map(r=>r.mapId);
  assert.equal(extra.length,4);
  assert(saved.extraMaps.every(r=>r.seriesInParent && r.sourceWarnings.includes('SOURCE_SCORE_MAP_COUNT_MISMATCH')));
  assert(extra.every(m=>!old.mapIds.includes(m)));
  assert.deepEqual(current.mapIds,[...old.mapIds,...extra].sort());
  assert.deepEqual(current.seriesKeys,old.seriesKeys);
  assert.equal(current.registrationAllowed,false);
  assert.equal(current.completeGlobalInventory,false);
});
