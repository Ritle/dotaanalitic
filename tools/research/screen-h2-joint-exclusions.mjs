import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {id,sha} from './exposure-ledger-core.mjs';
import {h2R4Sha256 as priorDigest,h2SourceArchivePath} from './h2-screen-sources.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';
import {reviewJointWindow} from './check-h2-joint-window.mjs';

const namespaces = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
function claim(seen,value) {
  id(value);
  assert(!seen.has(value),'duplicate_or_conflicting_membership');
  seen.add(value);
}

export function screenJointExclusions(receipt,bindings,inventories) {
  assert.equal(receipt.syntheticOnly,true,'rehearsal_required');
  assert(inventories.length > 0,'missing_exclusions');
  const excluded = Object.fromEntries(namespaces.map(key => [key,new Set(inventories.flatMap(inventory => {
    assert(Array.isArray(inventory[key]),'incomplete_exclusion_inventory');
    return inventory[key].map(id);
  }))]));
  const expected = new Map(), maps = new Set(), series = new Set(), meetings = new Set();
  for (const {key,slots} of receipt.scopes) for (const slot of slots) {
    claim(meetings,slot.matchId);
    expected.set(slot.matchId,{key,bestOf:slot.bestOf});
  }
  const seenBindings = new Set();
  const rows = bindings.map(binding => {
    const {key,meetingId,seriesId,mapIds,complete} = binding;
    claim(seenBindings,meetingId);
    const slot = expected.get(meetingId);
    assert(slot && key === slot.key,'meeting_outside_frozen_edition');
    assert(typeof complete === 'boolean' && Array.isArray(mapIds) && mapIds.length <= slot.bestOf,'invalid_series_binding');
    if (seriesId !== null) claim(series,seriesId);
    for (const mapId of mapIds) claim(maps,mapId);
    const minMaps = slot.bestOf === 2 ? 2 : Math.floor(slot.bestOf/2)+1;
    assert(!complete || mapIds.length >= minMaps,'incomplete_map_count');
    const {hits,status} = screenExposure({meetingId,seriesId,mapIds},excluded);
    return {key,meetingId,mapCount:mapIds.length,hits,status:status === 'excluded_whole_series' ? status :
      seriesId && complete ? 'candidate' : 'awaiting_membership'};
  });
  for (const [meetingId,{key}] of expected) if (!seenBindings.has(meetingId)) {
    const {hits,status} = screenExposure({meetingId,seriesId:null,mapIds:[]},excluded);
    rows.push({key,meetingId,mapCount:0,hits,status:status === 'excluded_whole_series' ? status : 'awaiting_membership'});
  }
  const candidates = rows.filter(r=>r.status === 'candidate');
  return {rows,scheduledSeries:expected.size,observedMaps:maps.size,candidateSeries:candidates.length,
    candidateMaps:candidates.reduce((n,r)=>n+r.mapCount,0),excludedSeries:rows.filter(r=>r.status === 'excluded_whole_series').length,
    pendingSeries:rows.filter(r=>r.status === 'awaiting_membership').length};
}

const priorPath = '.tools/pc2-dl31-union-20261211-r4.json';
async function readPinned(path,digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes),digest,'exclusion_input_digest_mismatch');
  return JSON.parse(bytes);
}

export async function readUpcomingExclusionInputs(sharedPath,digest,now=Date.now()) {
  assert(/^[a-f0-9]{64}$/.test(digest),'invalid_shared_digest');
  const baselineFile=readPinned(h2SourceArchivePath(priorDigest),priorDigest).catch(error=>{
    if (error.code!=='ENOENT') throw error;
    return readPinned(priorPath,priorDigest);
  });
  const [baseline,shared] = await Promise.all([baselineFile,readPinned(sharedPath,digest)]);
  assert(Array.isArray(shared.revisions) && shared.revisions.length && Date.parse(shared.observedAt)<=now,
    'invalid_shared_snapshot');
  assert(Array.isArray(shared.inventory?.pandaScoreMeetingIds),'missing_meeting_inventory');
  shared.inventory.pandaScoreMeetingIds.forEach(id);
  return {inventories:[baseline,shared.inventory],r4Sha256:priorDigest,registrySha256:digest,
    registryObservedAt:shared.observedAt};
}

export function screenUpcomingMeetings(watch,inventories,now=Date.now()) {
  const preflight = reviewJointWindow(watch,now);
  const sets = inventories.map(inventory => {
    assert(Array.isArray(inventory.pandaScoreMeetingIds),'missing_meeting_inventory');
    return new Set(inventory.pandaScoreMeetingIds.map(id));
  });
  assert(sets.length,'missing_exclusions');
  const editions = preflight.editions.map(({key,metadataStatus,observed})=>{
    if (!observed) return {key,metadataStatus,observedSeries:null,excludedIds:null,awaitingMapBindings:null};
    const slots = watch.reviews.find(event=>event.key === key).slots;
    const excludedIds = slots.map(row=>row.matchId).filter(meetingId=>sets.some(set=>set.has(meetingId)));
    return {key,metadataStatus,observedSeries:slots.length,excludedIds,awaitingMapBindings:slots.length-excludedIds.length};
  });
  return {format:'h2-joint-upcoming-exclusions-v1',checkedAt:preflight.evaluatedAt,watchStatus:preflight.watchStatus,
    watchCheckedAt:watch.checkedAt,editions,independenceEstablished:false,registrationPerformed:false};
}

async function rehearse() {
  const {replayJointRehearsal} = await import('./rehearse-h2-joint-registration.mjs');
  const {jointRehearsalFixture} = await import('../../tests/fixtures/h2-joint-registration.mjs');
  const {syntheticBindings} = await import('../../tests/fixtures/h2-joint-exclusions.mjs');
  const receipt = JSON.parse(await readFile('.tools/pc2-h2-joint-registration-trial-20261211.json'));
  replayJointRehearsal(receipt,jointRehearsalFixture(),sha(await readFile('.tools/s304-hero-fit-r1/artifact.json')));
  const r4 = await readPinned(priorPath,priorDigest);
  const shared = await readFile('.tools/h2-history-registry-exclusions-20261211.json');
  assert.equal(sha(shared),'f232136fa4275a85986343ef8341a5efbf68b9e31a9d7d2c59149c57f9b66549');
  const registry = JSON.parse(shared);
  const screen = rows=>screenJointExclusions(receipt,rows,[r4,registry.inventory]);
  const baseline = syntheticBindings(receipt.scopes);
  const {rows:clean,...control} = screen(baseline);
  assert(clean.every(row=>row.status === 'candidate'),'control_contains_overlap');
  const cases = receipt.scopes.map(({key})=>{
    const bindings = structuredClone(baseline);
    const target = bindings.find(row=>row.key === key);
    target.mapIds[1] = r4.mapIds[0];
    const {rows,...counts} = screen(bindings);
    assert(rows.every(row=>row.status === (row.meetingId === target.meetingId ? 'excluded_whole_series' : 'candidate')));
    return {edition:key,syntheticMeetingId:target.meetingId,removedMaps:control.candidateMaps-counts.candidateMaps,...counts,
      countFloorsMet:counts.candidateSeries >= receipt.floors.series && counts.candidateMaps >= receipt.floors.pairedMaps};
  });
  return {format:'h2-joint-exclusions-rehearsal-v1',syntheticOnly:true,receiptFingerprint:receipt.fingerprint,
    r4Sha256:priorDigest,registrySha256:sha(shared),registryObservedAt:registry.observedAt,control,cases,
    registrationPerformed:false,scoringPerformed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const output = args.pop();
  assert(/^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??''),'new local JSON output required');
  let report;
  if (!args.length) report = await rehearse();
  else {
    const [mode,watchPath,sharedPath,digest] = args;
    assert(args.length === 4 && mode === 'watch' && /^[a-f0-9]{64}$/.test(digest),
      'usage: watch WATCH_REPORT SHARED_SNAPSHOT SHARED_SHA .tools/NEW_REPORT.json');
    const now = Date.now();
    const [watchBytes,{inventories,...source}] = await Promise.all([readFile(watchPath),readUpcomingExclusionInputs(sharedPath,digest,now)]);
    report = {...screenUpcomingMeetings(JSON.parse(watchBytes),inventories,now),watchSha256:sha(watchBytes),...source};
  }
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(JSON.stringify({output,sha256:sha(bytes),editions:report.editions,cases:report.cases}));
}
