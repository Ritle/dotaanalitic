import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { extractExposure, id, sha } from './exposure-ledger-core.mjs';
import { databaseIds } from './review-series-exposure.mjs';
import { pinned } from './bo3-history-queue-details.mjs';

const root = 'docs/evidence/s3-09-';
const output = root+'series-exposure-review-r4.json';
const calendar = {path:root+'bo3-esl-calendar-2026-11-22.json',sha256:'2abe54739b2b6a68215ce068694622595aa406766c4f4232f4b900d5236946c7'};
const quality = {path:root+'bo3-final-direct-quality.json',sha256:'335bbb5611a3a86d070ef9aca614636e17dd4e79948e30b282ac0f95c492b306'};
const sorted = set => [...set].sort();
const key = (provider,value) => JSON.stringify([provider,id(value)]);

export function developmentIds(qualityReport, registered) {
  const selected = new Map();
  for (const [included,rows] of [[true,qualityReport.rows],[false,qualityReport.excluded]]) {
    for (const row of rows) {
      assert(!selected.has(row.seriesId),'duplicate evaluation row');
      selected.set(id(row.seriesId),{edition:row.edition,included});
    }
  }
  const maps = new Set(), series = new Set();
  for (const row of registered) {
    const expected = selected.get(row.seriesId);
    assert(expected && expected.edition===row.edition && expected.included===row.included,'registration mismatch');
    selected.delete(row.seriesId);
    series.add(key('opendota',row.seriesId));
    if (row.pandaScoreMeetingId!=null) {
      const native = key('pandascore',row.pandaScoreMeetingId);
      assert(!series.has(native),'duplicate PandaScore meeting');
      series.add(native);
    }
    assert(Array.isArray(row.mapIds));
    if (row.included) assert(row.mapIds.length===2 || row.mapIds.length===3);
    for (const map of row.mapIds) {
      assert(!maps.has(map),'duplicate map across series');
      maps.add(id(map));
    }
  }
  assert.equal(selected.size,0,'missing evaluated or excluded series');
  assert.equal(registered.length,qualityReport.denominator);
  return {mapIds:sorted(maps),seriesKeys:sorted(series)};
}

async function generate() {
  const {exposureCrosscheck} = await pinned(calendar.path,calendar.sha256);
  const refresh = await pinned(exposureCrosscheck.restoredReport,exposureCrosscheck.sha256);
  const previous = await pinned(refresh.crosscheck.path,refresh.crosscheck.sha256);
  const r3 = await pinned(refresh.crosscheck.previous.path,refresh.crosscheck.previous.sha256);
  const report = await pinned(quality.path,quality.sha256);
  const registered = [];
  const sources = [calendar,quality,{path:exposureCrosscheck.restoredReport,sha256:exposureCrosscheck.sha256},
    {path:refresh.crosscheck.path,sha256:refresh.crosscheck.sha256},refresh.crosscheck.previous];
  for (const [scope,digest] of Object.entries(report.terminalHashes)) {
    const path = root+scope+'-bo3-terminal-assessment.json';
    const terminal = await pinned(path,digest);
    const regPath = root+scope+'-bo3-registration.json';
    const reg = await pinned(regPath,terminal.registrationSha256);
    assert.equal(reg.window.bestOf,3);
    registered.push(...reg.rows);
    sources.push({path,sha256:digest},{path:regPath,sha256:terminal.registrationSha256});
  }
  const development = developmentIds(report,registered);
  const maps = new Set(previous.mapIds), series = new Set(previous.seriesKeys);
  assert(r3.mapIds.every(m=>maps.has(m)) && r3.seriesKeys.every(s=>series.has(s)));
  const db = await databaseIds(process.env.DATABASE_URL);
  for(const m of [...db.maps,...development.mapIds]) maps.add(m);
  for(const s of [...db.openDota,...db.panda,...development.seriesKeys]) series.add(s);
  const history = await pinned(report.inventory.path,report.inventory.sha256);
  const projection = extractExposure('v1-source',history);
  for(const row of projection.rows) {
    maps.add(row.matchId);
    if(row.seriesKey) series.add(row.seriesKey);
  }
  sources.push(report.inventory);
  for(const meeting of exposureCrosscheck.developmentExclusions) {
    const {input} = await pinned(meeting.evidence,meeting.sha256);
    assert.deepEqual(input.listing.mapIds,meeting.mapIds);
    assert.deepEqual(meeting.series.map(s=>key(s.provider,s.id)),[
      key('opendota',input.valve.node.providerSeriesId),key('pandascore',input.local?.matchId??input.panda?.meetingId)]);
    for(const m of meeting.mapIds) maps.add(id(m));
    for(const s of meeting.series) series.add(key(s.provider,s.id));
    sources.push({path:meeting.evidence,sha256:meeting.sha256});
  }
  const seriesKeys = sorted(series);
  return {format:'series-exposure-review-v1',capturedAt:new Date().toISOString(),completeGlobalInventory:false,
    registrationAllowed:false,sources,database:{maps:db.maps.length,openDotaSeries:db.openDota.length,
      pandaScoreSeries:db.panda.length,projectionSha256:sha(JSON.stringify(db))},
    history:{maps:new Set(projection.rows.map(row=>row.matchId)).size,
      verifiedNativeSeries:new Set(projection.rows.map(row=>row.seriesKey).filter(Boolean)).size},
    development:{evaluated:report.rows.length,excluded:report.excluded.length,maps:development.mapIds.length,
      pandaScoreMeetings:development.seriesKeys.length-registered.length},
    summary:{maps:maps.size,openDotaSeries:seriesKeys.filter(k=>JSON.parse(k)[0]==='opendota').length,
      pandaScoreSeries:seriesKeys.filter(k=>JSON.parse(k)[0]==='pandascore').length},
    mapIds:sorted(maps),seriesKeys};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const result = await generate();
  if (process.argv[2]==='--capture') {
    await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  } else {
    const frozen = JSON.parse(await readFile(output));
    assert.deepEqual({...result,capturedAt:frozen.capturedAt},frozen);
  }
  console.log(JSON.stringify({database:result.database,development:result.development,summary:result.summary}));
}
