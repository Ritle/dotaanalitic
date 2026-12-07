import assert from 'node:assert/strict';
import {pinned} from './research-inputs.mjs';

const panelSha = '7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110';
const panel = await pinned('.tools/s309-bo3-independent-capacity-20261207-r1.json', panelSha);
const reports = [
  ['12548','epic-2020','48a3697dbad5420199724b486dc09d558aab33014621fe4baaadbdf00e760ef6'],
  ['12906','singapore-2021','dda86b5869149cb59d3c33993f10acc2879f903e6730dc9f541e92589af79719'],
  ['14173','stockholm-2022','fda23a8ab8be7997b1f34e8218637a30ad2423f14e3639c1e014e1e547251e1e'],
  ['14268','ti-2022','da7695335dd06927ec70fded7fa2c205025157ae8307a1561fdff5511402d57a'],
  ['14417','arlington-2022','490bbcec9cbfbccc8dd8b2c6bd772f35a6fa3a63a26702f657646c16d59bc325'],
  ['13994','dubai-2022','a94c29df1a752eafccc9fea940e788ee6c8107494c89b3b6860be378e9929d98'],
  ['14388','malaysia-2022','15cb154bd7b4da7195745dc0f216bc107c5851d626e7aff7cfd49afa4140c880'],
  ['14391','riyadh-2022','7e75cf32871963119daf22450c358b9e6b377435c8b0784dcdfdd6a85ccd2b1d']
];

const seenMeetings = new Set(), seenSeries = new Set(), editions = [];
for (const [league, name, digest] of reports) {
  const report = await pinned('.tools/s309-' + name + '-opening-history-r1.json', digest);
  const edition = panel.historical.find(e => e.editionId === league);
  const expected = edition.rows.filter(r => r.status === 'metadata_candidate');
  assert.equal(report.panel, panelSha);
  assert.equal(report.unionSha, panel.unionInventorySha256);
  assert.deepEqual(report.pendingHistorySeries, []);
  assert.equal(report.meetings.length, expected.length);
  const totals = {screened: 0, tenVerified: 0, fiveNumeric: 0, fiveVerified: 0};
  const verifiedMeetings = [];
  for (const m of report.meetings) {
    const row = expected.find(r => r.meetingId === m.meetingId);
    assert(row && row.seriesId === m.seriesId && row.mapIds.includes(m.mapId));
    assert(!seenMeetings.has(m.meetingId) && !seenSeries.has(m.seriesId));
    seenMeetings.add(m.meetingId);
    seenSeries.add(m.seriesId);
    assert.deepEqual(m.members.map(p => p.slot), [0,1,2,3,4,128,129,130,131,132]);
    const players = new Set(m.members.map(p => p.player));
    const tenVerified = !players.has(null) && players.size === 10;
    const fiveNumeric = m.members.every(p => new Set(p.numericMaps).size >= 5);
    const fiveVerified = tenVerified && m.members.every(p => new Set(p.verifiedMaps).size >= 5);
    assert.deepEqual([tenVerified, fiveNumeric, fiveVerified], [m.tenVerified, m.fiveNumeric, m.fiveVerified]);
    totals.screened++;
    totals.tenVerified += Number(tenVerified);
    totals.fiveNumeric += Number(fiveNumeric);
    totals.fiveVerified += Number(fiveVerified);
    if (fiveVerified) verifiedMeetings.push(m.meetingId);
  }
  for (const [key, count] of Object.entries(totals)) assert.equal(count, report.summary[key]);
  editions.push({league, name, ...totals, verifiedMeetings});
}
assert.equal(seenMeetings.size, panel.historicalTotals.metadataCandidates);
const total = Object.fromEntries(['screened','tenVerified','fiveNumeric','fiveVerified'].map(
  key => [key, editions.reduce((n, e) => n + e[key], 0)]
));
console.log(JSON.stringify({editions, total, thresholds: panel.thresholds}, null, 2));
