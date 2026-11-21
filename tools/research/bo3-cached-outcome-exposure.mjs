import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { MatchSourceSchema } from '../../packages/ingestion/dist/index.js';
import { id, sha } from './exposure-ledger-core.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { cache } from './wallachia-prior-replay-inputs.mjs';

const path = name => 'docs/evidence/s3-09-' + name + '.json';
const output = path('series-exposure-review-r5');
const sources = [
  [path('series-exposure-review-r4'), '5787e5d930327a8186aa09cba5208b68053ee79f4c4a2fef72c78c3579cdac29'],
  [path('bo3-history-volume'), '57e18013c2ae0e4214302b61fe97ea1c5632758704183509421cb99de14c768c'],
  [path('bo3-queue-import'), 'ef738b60a41455be6647122cf74c2c2b9b7f508777ec4a1490b337a31158cc1b'],
  [path('bo3-freshness-import'), 'e5d46e7da3f3a308b64c6fd9ea3f6fa98e53ab86b5588772665e6fdc0dfba4d1'],
];

function nativeId(value) {
  if (typeof value === 'number') assert(Number.isSafeInteger(value), 'unsafe native ID');
  return id(String(value));
}

export function receiptIds(observation, expectedId, digest, asOf) {
  const { source, rawBody } = observation;
  assert.equal(source.provider, 'opendota');
  assert.equal(source.endpoint, '/matches/' + id(expectedId));
  assert.equal(source.payloadSha256, digest);
  assert.equal(sha(rawBody), digest);
  assert(Date.parse(source.fetchedAt) <= Date.parse(asOf), 'receipt after review');
  const raw = JSON.parse(rawBody);
  assert.deepEqual(MatchSourceSchema.parse(raw), observation.data);
  assert.equal(nativeId(raw.match_id), expectedId);
  assert.equal(typeof raw.radiant_win, 'boolean', 'no map outcome');
  const series = raw.series_id;
  return { mapId: expectedId, seriesId: series == null || String(series) === '0' ? null : nativeId(series) };
}

async function build(capturedAt) {
  const [parent, volume, queue, freshness] = await Promise.all(sources.map(([p,h]) => pinned(p,h)));
  assert(Date.parse(parent.capturedAt) <= Date.parse(capturedAt));
  const directories = [cache, '.tools/bo3-queue-full', '.tools/bo3-freshness-full'];
  const files = new Map();
  function remember(dir, matchId, digest, seriesId) {
    const file = dir + '/' + id(matchId) + '.json.gz';
    const existing = files.get(file);
    if (existing) {
      assert.equal(existing.digest, digest);
      if (existing.seriesId != null && seriesId != null) assert.equal(existing.seriesId, seriesId);
    }
    files.set(file, { matchId, digest, seriesId: seriesId ?? existing?.seriesId });
  }
  for (const [map, hash] of Object.entries(volume.cacheHashes)) remember(cache, map, hash);
  for (const [rows, kinds, dir] of [[queue.details,['previous_cache','new_detail'],directories[1]],
    [freshness.details,['cache','fetch'],directories[2]]]) {
    for (const row of rows) {
      assert(kinds.includes(row.source), 'unrecognized receipt source');
      remember(row.source === kinds[0] ? cache : dir, row.id, row.payloadSha256, row.seriesId);
    }
  }
  const maps = new Set(parent.mapIds), series = new Set(parent.seriesKeys);
  const reviewed = new Map(), additions = [];
  for (const [file, ref] of files) {
    const obs = JSON.parse(gunzipSync(await readFile(file)));
    const { mapId, seriesId } = receiptIds(obs, ref.matchId, ref.digest, capturedAt);
    if (ref.seriesId !== undefined) assert.equal(seriesId, ref.seriesId);
    if (reviewed.has(mapId)) assert.equal(reviewed.get(mapId), seriesId, 'conflicting series membership');
    reviewed.set(mapId, seriesId);
  }
  for (const [mapId, seriesId] of [...reviewed].sort(([a],[b]) => a.localeCompare(b, 'en'))) {
    const key = seriesId && JSON.stringify(['opendota', seriesId]);
    if (!maps.has(mapId) || (key && !series.has(key))) additions.push({mapId, seriesId});
    maps.add(mapId);
    if (key) series.add(key);
  }
  const mapIds = [...maps].sort(), seriesKeys = [...series].sort();
  return { format: parent.format, capturedAt, completeGlobalInventory: false, registrationAllowed: false,
    sources: sources.map(([path,sha256]) => ({path,sha256})),
    review: { files: files.size, distinctMaps: reviewed.size, mapsWithoutSeries: [...reviewed.values()].filter(s => s === null).length,
      newMaps: maps.size - parent.mapIds.length, newOpenDotaSeries: series.size - parent.seriesKeys.length, additions },
    summary: {maps: maps.size, openDotaSeries: seriesKeys.filter(s => JSON.parse(s)[0] === 'opendota').length,
      pandaScoreSeries: parent.summary.pandaScoreSeries}, mapIds, seriesKeys };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['capture','verify'].includes(mode));
  const original = mode === 'verify' ? await readFile(output,'utf8') : null;
  const result = await build(original ? JSON.parse(original).capturedAt : new Date().toISOString());
  const bytes = JSON.stringify(result,null,2) + '\n';
  if (original) assert.equal(bytes, original);
  else await saveOnce(output,bytes);
  console.log(result.summary, result.review.files, result.review.newMaps, result.review.newOpenDotaSeries);
}
