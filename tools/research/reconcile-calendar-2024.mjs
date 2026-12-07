import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';

const inputs = {
  'yr24-seven-input.json':'9cd4104d7ba2bf8e237484e4d946619fbaf8ac5d9323c790974ea11137a153ad',
  'panel503-s3-09-bo3-earlier-elo-input.json':'1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925',
  'panel503-s3-09-liquipedia-tier-list-crosscheck.json':'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  'pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d',
  's3-09-pc2-2024-calendar-panda-r1.json':'682832269c2b0e4cf1aff8c357960ff5377a7f8aea4473011eb8f65b68f0e7cd'
};

export function verifyEditionWindow(meetings, start, end) {
  const finished = meetings.filter(r => r.status === 'finished');
  assert(finished.length && finished.every(r => Date.parse(r.beginAt) < Date.parse(r.endAt)));
  assert.equal(finished.map(r=>r.beginAt.slice(0,10)).sort()[0], start, 'Wrong first day of play');
  assert.equal(finished.map(r=>r.endAt.slice(0,10)).sort().at(-1), end, 'Wrong last day of play');
}

export async function reconcile() {
  const [seven, early, extra, ledger, panda] = await Promise.all(Object.entries(inputs)
    .map(([file, digest]) => pinned('.tools/'+file, digest)));
  const bytes = await readFile('docs/evidence/s3-09-tier1-calendar-2024.json');
  const calendar = JSON.parse(bytes);
  const scheduled = calendar.rows.filter(r=>r[3] && r[4]);
  assert.equal(scheduled.length,13);
  assert.equal(calendar.rows.filter(r=>r[3]===null && r[4]===null && r[0].endsWith('1x1')).length,1);
  for (const index of [0,3,4]) assert.equal(new Set(scheduled.map(r=>r[index])).size, scheduled.length);
  const seenMaps = new Set(ledger.inventory.mapIds);
  const allMeetings = new Set();
  const allMaps = new Set();
  const editions = [];
  for (const [name,start,end,leagueId,edition] of scheduled) {
    const catalogue = panda.catalogue.rows.filter(r=>String(r.id)===edition);
    assert.equal(catalogue.length,1);
    const original = seven.editions.find(e=>e.leagueId===leagueId);
    if (original) assert.equal(original.edition,edition);
    const meetings = original?.meetings ?? panda.meetings[edition];
    verifyEditionWindow(meetings.rows, start, end);
    for (const r of meetings.rows) {
      assert(!allMeetings.has(r.id),'Repeated meeting');
      allMeetings.add(r.id);
    }
    const maps = [seven.openDota,early.metadata,extra.metadata].flatMap(batch=>batch.rows.filter(r=>String(r.leagueid)===leagueId));
    assert(maps.length);
    for (const map of maps) {
      assert(!allMaps.has(map.match_id),'Repeated native map');
      allMaps.add(map.match_id);
    }
    const exposedMaps = maps.filter(map=>seenMaps.has(map.match_id)).length;
    assert.equal(exposedMaps,maps.length,'Archived map outside the exposure inventory: review before continuing');
    const groups = new Set(maps.filter(r=>r.series_type===1 && /^[1-9]\d*$/.test(r.series_id)).map(r=>r.series_id));
    const stages = catalogue[0].stages;
    const scope = {leagueId,edition,stages:stages.map(t=>t.id)};
    const source = {leagueId,edition,name,meetings,stages:{total:stages.length,rows:stages}};
    const reviewed = reviewEdition(source,scope,maps,{leagueId,candidateSeriesIds:[]},ledger.inventory);
    const nodes = original?.valve.grid.nodes.filter(n=>n.type===2 && n.maps.length);
    const seenNodes = nodes?.filter(n=>n.maps.some(id=>seenMaps.has(id)));
    editions.push({name,start,end,leagueId,edition,slug:catalogue[0].slug,
      providerBegin:catalogue[0].begin,providerEnd:catalogue[0].end,
      listed:meetings.total,finishedBo3:reviewed.finishedBo3,meetingCounts:reviewed.counts,
      meetings:reviewed.meetings,stageCounts:reviewed.stages,observedNativeGroups:groups.size,
      archivedMaps:maps.length,mapsInLedger:exposedMaps,valveNodes:nodes?.length??null,
      valveNodesWithExposure:seenNodes?.length??null});
  }
  const sum = field => editions.reduce((n,e)=>n+e[field],0);
  return {format:'bo3-2024-calendar-reconciliation-v1', inputs,calendarSha256:sha(bytes),
    calendarRows:calendar.rows.length,soloEditions:1,teamEditions:editions.length,
    registryRevisions:ledger.revisions,registryVerifiedAt:'2026-12-07T22:07:55.366Z',editions,
    finishedBo3:sum('finishedBo3'),archivedMaps:sum('archivedMaps'),mapsInLedger:sum('mapsInLedger'),
    directMeetingHits:editions.reduce((n,e)=>n+(e.meetingCounts.previously_seen??0),0),
    independentlyAdmitted:0,registrationPerformed:false};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [output,...extra] = process.argv.slice(2);
  assert(output && !extra.length,'Expected an unused output path');
  const report = await reconcile();
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.table(report.editions.map(e=>({league:e.leagueId,bo3:e.finishedBo3,groups:e.observedNativeGroups,
    mapped:e.meetingCounts.previously_seen??0,maps:e.archivedMaps,hits:e.mapsInLedger})));
}
