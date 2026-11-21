import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { MatchSourceSchema } from '../../packages/ingestion/dist/index.js';
import { receiptIds } from '../../tools/research/bo3-cached-outcome-exposure.mjs';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';

const asOf = '2026-11-21T22:00:00.000Z';
function receipt(seriesId = 12, winner = false) {
  const raw = {match_id: 109, series_id: seriesId, radiant_win: winner};
  const rawBody = JSON.stringify(raw);
  return { rawBody, data: MatchSourceSchema.parse(raw), source: { provider: 'opendota', endpoint: '/matches/109',
    payloadSha256: sha(rawBody), fetchedAt: asOf } };
}
const project = o => receiptIds(o,'109',o.source.payloadSha256,asOf);
test('counts a recorded defeat as an exposed outcome and preserves unknown series', () => {
  assert.deepEqual(project(receipt()), {mapId:'109',seriesId:'12'});
  for (const unknown of [0,'0',null]) assert.deepEqual(project(receipt(unknown)), {mapId:'109',seriesId:null});
  assert.throws(() => project(receipt(12,null)), /no map outcome/);
  assert.throws(() => project(receipt(Number.MAX_SAFE_INTEGER + 1)), /unsafe native ID/);
});
test('rejects changed bytes, different receipt endpoint and future observations', () => {
  const o = receipt();
  assert.throws(() => project({...o, rawBody:o.rawBody+' '}));
  assert.throws(() => project({...o,source:{...o.source,endpoint:'/matches/119'}}));
  assert.throws(() => project({...o,source:{...o.source,fetchedAt:'2026-11-21T22:00:00.001Z'}}), /after review/);
});
test('new plan binds a monotonic exclusion inventory and preserves the candidate and window', async () => {
  const read = path => readFile(new URL('../../' + path,import.meta.url));
  const base='tools/research/bo3-direct-esl-registration-plan';
  const [before,after] = await Promise.all([base+'.json',base+'-r2.json'].map(async p => JSON.parse(await read(p))));
  assert.deepEqual({...after,exposure:before.exposure,preparedAt:before.preparedAt},before);
  const data = await Promise.all([before,after].map(async p => {
    const {path,sha256} = p.exposure.inventory, bytes = await read(path);
    assert.equal(sha(bytes),sha256);
    return JSON.parse(bytes);
  }));
  const [parent,current] = data;
  assert(current.capturedAt > parent.capturedAt && after.preparedAt >= current.capturedAt);
  assert.equal(current.completeGlobalInventory,false);
  assert.equal(current.registrationAllowed,false);
  const maps = new Set(parent.mapIds), series = new Set(parent.seriesKeys);
  for (const {mapId,seriesId} of current.review.additions) {
    maps.add(mapId);
    if (seriesId) series.add(JSON.stringify(['opendota',seriesId]));
  }
  assert.deepEqual([...maps].sort(),current.mapIds);
  assert.deepEqual([...series].sort(),current.seriesKeys);
  assert.equal(maps.size - parent.mapIds.length,35);
  assert.equal(series.size - parent.seriesKeys.length,12);
});
