import assert from 'node:assert/strict';
import {pinned} from './research-inputs.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

const [file, digest] = process.argv.slice(2);
const report = await pinned(file, digest);
const panel = await pinned('.tools/pc1-bo3-exposure-capacity-r1.json', report.panel);
assert.equal(report.format, 'bo3-late-archive-screen-v1');
const rows = new Map(panel.rows.map(r => [r.meetingId, r]));
const bySeries = new Map(panel.rows.filter(r => r.seriesId).map(r => [r.seriesId, r]));
const byMap = new Map(panel.rows.flatMap(r => r.mapIds.map(id => [id, r])));
const meetings = new Set(), mapIds = new Set();
for (const edition of report.editions) {
  for (const id of Object.keys(edition.projection.routes?.meetings ?? {})) {
    assert.equal(rows.get(id)?.editionId, edition.editionId);
    meetings.add(id);
  }
}
for (const source of report.sources) {
  for (const [kind, id] of source.winnerFields) {
    const row = {map: byMap, series: bySeries, meeting: rows}[kind].get(id);
    assert(row && row.editionId !== '14268');
    meetings.add(row.meetingId);
    if (kind === 'map') mapIds.add(id);
  }
}
const seriesKeys = [...meetings].flatMap(id => {
  const series = rows.get(id).seriesId;
  return [JSON.stringify(['pandascore', id]), ...(series ? [JSON.stringify(['opendota', series])] : [])];
});
assert(process.env.RESEARCH_DATABASE_URL && meetings.size > 0);
const result = await combineSeriesExposure({mapIds: [...mapIds], seriesKeys},
  {archiveReport: digest}, process.env.RESEARCH_DATABASE_URL);
assert(seriesKeys.every(id => result.known.seriesKeys.includes(id)));
assert([...mapIds].every(id => result.known.mapIds.includes(id)));
console.log(JSON.stringify({meetings: meetings.size, individualMapOutcomes: mapIds.size, revisions: result.revisions.length}));
