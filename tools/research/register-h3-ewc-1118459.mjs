/** Only the two reviewed map IDs and native series key enter the exposure ledger. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from './exposure-ledger-core.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

const file = new URL('../../docs/evidence/s3-04-h3-ewc-1118459-calibration-extension.json', import.meta.url);
const bytes = await readFile(file);
const revision = sha(bytes);
assert.equal(revision, 'f943d45c7e1ce496d15a5a63a8cfa6516573f85d5fdbe6e1f4badfa90f623727');
const report = JSON.parse(bytes);
const mapIds = report.addedCalibrationMapIds;
assert.deepEqual(mapIds, ['8887325211', '8887432754']);
assert.equal(report.membership.valveSeriesId, '1118459');
assert.equal(report.independentDisposition, 'excluded_as_previously_exposed');
const seriesKeys = [JSON.stringify(['opendota',report.membership.valveSeriesId])];
const publish = process.argv[2] === '--publish';
assert(process.argv.length === (publish ? 3 : 2), 'Expected no arguments or --publish');
if (publish) assert(process.env.RESEARCH_DATABASE_URL, 'RESEARCH_DATABASE_URL required');
const result = await combineSeriesExposure({mapIds,seriesKeys}, {
  adapter:sha(await readFile(new URL(import.meta.url))), revision, paired:report.inputs.paired,
}, publish ? process.env.RESEARCH_DATABASE_URL : undefined);
assert(mapIds.every(id => result.known.mapIds.includes(id)) && result.known.seriesKeys.includes(seriesKeys[0]));
console.log(JSON.stringify({published:publish, maps:mapIds.length, series:seriesKeys.length,
  revisions:result.revisions?.length, revision}));
