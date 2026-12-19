import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sha} from './exposure-ledger-core.mjs';
import {countPlannedMaps,reviewJointWindow} from './check-h2-joint-window.mjs';
import {compareOrganizerSchedules,readOrganizerDocuments} from './compare-h2-organizer-schedules.mjs';
import {readUpcomingExclusionInputs,screenUpcomingMeetings} from './screen-h2-joint-exclusions.mjs';

function sumCounts(counts) {
  return counts.reduce((total,row)=>({
    series:total.series+row.series,minMaps:total.minMaps+row.minMaps,maxMaps:total.maxMaps+row.maxMaps,
  }),countPlannedMaps([]));
}

export function summarizeJointReadiness(watch,documents,inventories,now=Date.now()) {
  const capture = Date.parse(watch.checkedAt);
  const plan = reviewJointWindow(watch,capture);
  const official = compareOrganizerSchedules(watch,documents,now);
  const screen = screenUpcomingMeetings(watch,inventories,capture);
  const editions = official.editions.map((event,i)=>{
    const edition = screen.editions[i];
    const provider = watch.reviews.find(row=>row.key === event.key);
    const usable = official.providerFresh && edition.excludedIds !== null &&
      event.status !== 'earliest_series_reached' && provider.slots.every(row=>Date.parse(row.scheduledAt)>now);
    if (!usable) return {schedule:event,planned:null,excluded:null,remaining:null};
    const excludedIds = new Set(edition.excludedIds);
    return {schedule:event,planned:plan.editions[i].observed,excluded:countPlannedMaps(provider.slots.filter(row=>excludedIds.has(row.matchId))),
      remaining:countPlannedMaps(provider.slots.filter(row=>!excludedIds.has(row.matchId)))};
  });
  const countsAvailable = editions.every(edition=>edition.remaining !== null);
  const remaining = countsAvailable ? sumCounts(editions.map(edition=>edition.remaining)) : null;
  const excluded = countsAvailable ? sumCounts(editions.map(edition=>edition.excluded)) : null;
  const {floors} = plan;
  // Exposed maps are still part of the denominator. This is the best case
  // over the possible lengths of the scheduled series, not measured coverage.
  const coverageDenominator = remaining ? remaining.maxMaps+excluded.minMaps : 0;
  const maxPairedCoverage = coverageDenominator ? remaining.maxMaps/coverageDenominator : null;
  const completeSchedule = Boolean(official.earliestCorroboratedStart && remaining);
  const mapBudget = completeSchedule ? plan.mapBudget : null;
  const deficits = completeSchedule ? {
    series:Math.max(0,floors.series-remaining.series),
    maps:Math.max(0,floors.pairedMaps-remaining.maxMaps),
    coverage:maxPairedCoverage < floors.pairedCoverage,
  } : null;
  const status = !deficits ? 'schedule_unconfirmed' :
    mapBudget.status !== 'within_limit' ? 'map_budget_'+mapBudget.status :
    deficits.series || deficits.maps || deficits.coverage ? 'insufficient_planned_capacity' : 'planned_capacity_possible';
  return {format:'h2-joint-readiness-summary-v1',checkedAt:official.checkedAt,status,
    selectionSha256:plan.selectionSha256,policySha256:plan.parentPolicySha256,candidateSha256:plan.candidateSha256,
    watchCheckedAt:watch.checkedAt,providerFresh:official.providerFresh,earliestCorroboratedStart:official.earliestCorroboratedStart,
    tier1Reviewed:official.editions.every(edition=>edition.tier1Reviewed === true),editions,remaining,excluded,
    floors,deficits,mapBudget,maxPairedCoverage:completeSchedule ? maxPairedCoverage : null,
    independenceEstablished:false,registrationPerformed:false,scoringPerformed:false};
}

export function buildReadinessSnapshot(watchBytes,documents,{inventories,...source},now) {
  const watch=JSON.parse(watchBytes);
  const summary={...summarizeJointReadiness(watch,documents,inventories,now),format:'h2-joint-readiness-summary-v2',
    watchSha256:sha(watchBytes),...source,reviewFileSha256:Object.fromEntries(
      Object.entries(documents).map(([key,doc])=>[key,doc.reviewFileSha256]))};
  return {summary,watch,inventories};
}

export async function readReadinessSnapshot(watchPath,directory,sharedPath,sharedDigest,now) {
  const [watch,documents,exclusions]=await Promise.all([
    readFile(watchPath),readOrganizerDocuments(directory),readUpcomingExclusionInputs(sharedPath,sharedDigest,now),
  ]);
  return buildReadinessSnapshot(watch,documents,exclusions,now);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [watchPath,directory,sharedPath,sharedDigest,output,...extra] = process.argv.slice(2);
  assert(watchPath && directory && sharedPath && sharedDigest && /^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'') && !extra.length,
    'usage: summarize-h2-joint-readiness WATCH REVIEW_DIRECTORY SHARED_SNAPSHOT SHARED_SHA .tools/NEW_REPORT.json');
  const {summary}=await readReadinessSnapshot(watchPath,directory,sharedPath,sharedDigest,Date.now());
  const bytes = JSON.stringify(summary,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(JSON.stringify({output,sha256:sha(bytes),status:summary.status,remaining:summary.remaining,
    deficits:summary.deficits,mapBudget:summary.mapBudget,earliestCorroboratedStart:summary.earliestCorroboratedStart}));
}
