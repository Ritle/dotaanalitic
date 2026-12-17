/** Only early history IDs are disclosed. The target was already registered by PC2. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from './exposure-ledger-core.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

const bytes = await readFile(new URL('../../docs/evidence/s3-04-h3-ewc-1118590-scope.json', import.meta.url));
const revision = sha(bytes);
assert.equal(revision, '3e98bd115363eacfbb69b7310a1c4ced0ed6d0bf243d38d58574c4d4d48b4fd1');
const {history, target, earlyIndexSha256} = JSON.parse(bytes);
const mapIds = Object.values(history).flat();
const seriesKeys = Object.keys(history).map(id => JSON.stringify(['opendota', id]));
assert.equal(new Set(mapIds).size, 8);
assert.equal(seriesKeys.length, 4);
assert(!history['1118590'] && target['1118590'].every(id => !mapIds.includes(id)));
const publish = process.argv[2] === '--publish';
assert(process.argv.length === (publish ? 3 : 2), 'Expected no arguments or --publish');
if (publish) assert(process.env.RESEARCH_DATABASE_URL, 'RESEARCH_DATABASE_URL required');
const result = await combineSeriesExposure({mapIds, seriesKeys}, {
  adapter:sha(await readFile(new URL(import.meta.url))), revision, index:earlyIndexSha256,
}, publish ? process.env.RESEARCH_DATABASE_URL : undefined);
assert(mapIds.every(id => result.known.mapIds.includes(id)) &&
  seriesKeys.every(key => result.known.seriesKeys.includes(key)));
console.log(JSON.stringify({published:publish, maps:mapIds.length, series:seriesKeys.length,
  revisions:result.revisions?.length, revision}));
