// Publish only the already reviewed map and series IDs from the pinned PC2 handoff.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from './exposure-ledger-core.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

const file = new URL('../../docs/evidence/s3-04-h3-ewc-six-bo2-calibration-extension.json', import.meta.url);
const bytes = await readFile(file);
const revision = sha(bytes);
assert.equal(revision, '052eac7a6d29e91c632c3a45c3d5cc452c129e73ca57888a666293384ce2820d');
const report = JSON.parse(bytes);
const mapIds = Object.values(report.targetSeries).flatMap(s => s.membership.sourceMapIds).sort();
assert.deepEqual(mapIds, report.addedCalibrationMapIds);
const seriesKeys = Object.keys(report.targetSeries).map(id => JSON.stringify(['opendota', id])).sort();
assert.equal(new Set(mapIds).size, 12);
assert.equal(seriesKeys.length, 6);
const publish = process.argv[2] === '--publish';
assert(process.argv.length === (publish ? 3 : 2), 'Expected no arguments or --publish');
if (publish) assert(process.env.RESEARCH_DATABASE_URL, 'RESEARCH_DATABASE_URL required');
const result = await combineSeriesExposure({mapIds, seriesKeys}, {
  adapter: sha(await readFile(new URL(import.meta.url))), revision, paired: report.inputs['paired-inputs-final.json'],
}, publish ? process.env.RESEARCH_DATABASE_URL : undefined);
assert(mapIds.every(id => result.known.mapIds.includes(id)));
assert(seriesKeys.every(key => result.known.seriesKeys.includes(key)));
console.log(JSON.stringify({published: publish, maps: mapIds.length, series: seriesKeys.length,
  revisions: result.revisions?.length, revision}));
