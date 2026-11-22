import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, saveOnce} from './bo3-history-queue-details.mjs';
import {id, sha} from './exposure-ledger-core.mjs';

const prefix = 'docs/evidence/s3-09-';
const oldPlan = 'tools/research/bo3-direct-esl-registration-plan-r9.json';
const newPlan = 'tools/research/bo3-direct-esl-registration-plan-r10.json';
const output = prefix + 'archive-map-native-links.json';
const newLedger = prefix + 'series-exposure-review-r13.json';
const pagesPath = prefix + 'archive-map-native-pages.json.gz';
const pagesHash = 'fc69eb7ccb7f586f62ce330885f31702ad123acf0b19c2efa960e572bd9a241c';
const targetHash = '7bb2a2a4ca389b354257011eb139fc9267e00566023bccba2f443cce56f7bafa';
const json = value => JSON.stringify(value, null, 2) + '\n';

// A page can legitimately omit maps. Only an exact map with both native IDs can exclude a series.
export function nativeLinks(pages, targets, parent) {
  const knownMaps = new Set(parent.mapIds);
  assert(targets.length > 0 && new Set(targets).size === targets.length);
  assert.deepEqual(pages.flatMap(p => p.batch), targets);
  const seriesLeagues = new Map();
  const unknownSeries = [], missingMap = [], unknownLeague = [];
  let linkedMaps = 0;
  for (const p of pages) {
    assert(p.batch.length > 0 && p.batch.length <= 125);
    for (const map of p.batch) assert(knownMaps.has(id(map)), 'map outside prior exclusions');
    const url = new URL('https://api.opendota.com/api/explorer');
    const sql = 'SELECT match_id::text AS map,leagueid::text AS league,series_id::text AS series FROM matches WHERE match_id IN (' +
      p.batch.join(',') + ') ORDER BY match_id LIMIT ' + (p.batch.length + 1);
    url.searchParams.set('sql', sql);
    assert.equal(p.url, url.href);
    assert.equal(sha(p.body), p.sha256);
    const response = JSON.parse(p.body);
    assert.equal(response.err, null);
    assert.equal(response.rowCount, response.rows.length);
    const remaining = new Set(p.batch);
    for (const row of response.rows) {
      assert.deepEqual(Object.keys(row).sort(), ['league', 'map', 'series']);
      assert(remaining.delete(id(row.map)), 'duplicate or unrequested map');
      if (row.league === null || row.league === '0') { unknownLeague.push(row.map); continue; }
      const league = id(row.league);
      if (row.series === null || row.series === '0') { unknownSeries.push(row.map); continue; }
      const series = id(row.series);
      assert(!seriesLeagues.has(series) || league === seriesLeagues.get(series), 'inconsistent league for native series');
      seriesLeagues.set(series, league);
      linkedMaps++;
    }
    missingMap.push(...remaining);
  }
  const knownSeries = new Set(parent.seriesKeys);
  const addedKeys = [...seriesLeagues.keys()].map(s => JSON.stringify(['opendota', s])).filter(k => !knownSeries.has(k)).sort();
  return {linkedMaps, distinctSeries: seriesLeagues.size, addedKeys, missingMap, unknownSeries, unknownLeague};
}

async function run(mode) {
  assert(['capture', 'verify'].includes(mode));
  const plan = await pinned(oldPlan, '395a361b0942bfc61749ca2de69f62951e37783426928efee8be0fac7058430b');
  const ref = plan.exposure.inventory;
  const parent = await pinned(ref.path, ref.sha256);
  const pages = await pinned(pagesPath, pagesHash);
  const targets = pages.flatMap(p => p.batch);
  assert.equal(sha(JSON.stringify(targets)), targetHash);
  assert.deepEqual(targets, [...targets].sort());
  let capturedAt = parent.capturedAt;
  for (const p of pages) {
    assert(Date.parse(p.fetchedAt) >= Date.parse(capturedAt), 'page predates preceding observation');
    capturedAt = p.fetchedAt;
  }
  const archive = {path: '.tools/s304-series-reconciliation-r1.json', sha256: 'ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3'};
  if (mode === 'capture') {
    const original = await pinned(archive.path, archive.sha256);
    assert.deepEqual([...original.result.ledger.unresolvedMapIds].sort(), targets);
  }
  const links = nativeLinks(pages, targets, parent);
  const report = {format: 'bo3-archive-map-native-links-v1', capturedAt, archive, parent: ref,
    pages: {path: pagesPath, sha256: pagesHash, count: pages.length}, sortedTargetsSha256: targetHash, targetCount: targets.length,
    ...links, completeGlobalInventory: false, registrationAllowed: false};
  const added = {maps: 0, openDotaSeries: links.addedKeys.length, pandaScoreSeries: 0};
  const ledger = {...parent, capturedAt, sources: {[ref.path]: ref.sha256, [output]: sha(json(report))}, added,
    summary: {...parent.summary, openDotaSeries: parent.summary.openDotaSeries + added.openDotaSeries},
    seriesKeys: [...parent.seriesKeys, ...links.addedKeys].sort()};
  const updatedPlan = {...plan, preparedAt: capturedAt, exposure: {inventory: {path: newLedger, sha256: sha(json(ledger))}}};
  for (const [path, value] of [[output, report], [newLedger, ledger], [newPlan, updatedPlan]]) {
    if (mode === 'capture') {
      try { await saveOnce(path, json(value)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    assert.equal(sha(await readFile(path)), sha(json(value)), path);
  }
  console.log(JSON.stringify({linkedMaps: links.linkedMaps, added, summary: ledger.summary}));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await run(process.argv[2] ?? 'verify');
