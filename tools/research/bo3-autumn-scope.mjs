// Preliminary exposure ceiling only. Never request outcomes or team identities.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const editions = ['18324', '18863', '18920', '18988'];
const query = 'SELECT leagueid, match_id::text, series_id::text, series_type, start_time FROM matches ' +
  'WHERE leagueid IN (' + editions.join(',') + ') AND start_time >= 1756684800 AND start_time < 1767225600 ORDER BY leagueid,match_id LIMIT 1001';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const reportPath = 'docs/evidence/s3-09-bo3-autumn-scope.json';
const mode = process.argv[2];
assert(process.argv.length === 3 && ['capture', 'verify'].includes(mode));
let source;
if (mode === 'capture') {
  const url = new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql', query);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const data = JSON.parse(bytes);
  assert.equal(data.err, null);
  source = { query, fetchedAt: new Date().toISOString(), responseSha256: sha(bytes), rows: data.rows };
} else source = JSON.parse(await readFile(reportPath)).source;
assert.equal(source.query, query);
assert(Array.isArray(source.rows) && source.rows.length > 0 && source.rows.length < 1001);
const archiveBytes = await readFile('.tools/s304-series-reconciliation-r1.json');
assert.equal(sha(archiveBytes), 'ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3');
const archive = JSON.parse(archiveBytes).result.ledger;
const reviewBytes = await readFile('docs/evidence/s3-09-series-exposure-review-r3.json');
const review = JSON.parse(reviewBytes);
const knownMaps = new Set([...archive.maps.map(m => m.matchId), ...review.mapIds]);
const knownSeries = new Set([...archive.canonicalSeriesKeys, ...review.seriesKeys]);
const seen = new Set(), groups = new Map();
for (const row of source.rows) {
  assert.deepEqual(Object.keys(row).sort(), ['leagueid','match_id','series_id','series_type','start_time']);
  assert(editions.includes(String(row.leagueid)) && /^\d+$/.test(row.match_id) && !seen.has(row.match_id));
  assert(Number.isInteger(row.start_time) && row.start_time >= 1756684800 && row.start_time < 1767225600);
  seen.add(row.match_id);
  if (!row.series_id || row.series_id === '0') continue;
  assert(/^\d+$/.test(row.series_id));
  const group = groups.get(row.series_id) ?? { league: String(row.leagueid), type: row.series_type, maps: [] };
  assert(group.league === String(row.leagueid) && group.type === row.series_type);
  group.maps.push(row.match_id);
  groups.set(row.series_id, group);
}
const counts = editions.map(league => {
  const bo3 = [...groups].filter(([, g]) => g.league === league && g.type === 1);
  const known = bo3.filter(([id, g]) => knownSeries.has(JSON.stringify(['opendota', id])) || g.maps.some(map => knownMaps.has(map)));
  return { league, observedBo3: bo3.length, knownOverlap: known.length, remainingUpperBound: bo3.length - known.length };
});
const report = { format: 'bo3-autumn-2025-scope-v1', source, archiveSha256: sha(archiveBytes), reviewSha256: sha(reviewBytes),
  counts, mapsWithoutSeriesId: source.rows.filter(r => !r.series_id || r.series_id === '0').length, registrationAllowed: false };
if (mode === 'capture') await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
else assert.deepEqual(JSON.parse(await readFile(reportPath)), report);
console.log(JSON.stringify(counts));
