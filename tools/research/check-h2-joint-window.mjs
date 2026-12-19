import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const selectionBytes = readFileSync(new URL('../../docs/evidence/h2-january-joint-window-owner-selection-20261211.json',import.meta.url));
const policyBytes = readFileSync(new URL('./player-hero-conditional-future-policy.json',import.meta.url));
const selectionSha256 = sha(selectionBytes);
assert.equal(selectionSha256,'159b6f94c4d3f970cb97093a562c01ed383cdd0a9630f91081bdfb59f127beab','selection_changed');
const selection = JSON.parse(selectionBytes);
assert.equal(sha(policyBytes),selection.parentPolicySha256,'parent_policy_changed');
const policy = JSON.parse(policyBytes);
assert.equal(policy.candidate.artifactSha256,selection.candidateSha256,'candidate_binding_changed');
const sample = policy.evaluation.sampleFloors;
const limit = policy.budget.maxTargetMaps;
assert(Number.isSafeInteger(limit) && limit > 0,'invalid_target_map_budget');
const floors = {series:sample.developmentTestSeries,pairedMaps:sample.developmentTestMaps,
  eachLabel:sample.minEachLabelPerFittedOrScoredBlock,pairedCoverage:policy.evaluation.criteria.pairedCoverageMinimum};
const keys = selection.scope.map(row => row.key);
const bounds = ['2027-01-08T00:00:00.000Z','2027-01-19T00:00:00.000Z','2027-02-02T00:00:00.000Z'].map(Date.parse);
const mapMinimum = new Map([[1,1],[2,2],[3,2],[5,3]]);
const instant = value => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
};
export const countPlannedMaps = slots => ({series:slots.length,minMaps:slots.reduce((n,row) => n + mapMinimum.get(row.bestOf),0),
  maxMaps:slots.reduce((n,row) => n + row.bestOf,0)});

// The evaluator counts the full inventory, including maps outside the paired cohort.
function mapBudget({minMaps,maxMaps}) {
  const status = minMaps > limit ? 'exceeded' : maxMaps > limit ? 'at_risk' : 'within_limit';
  return {limit,minMaps,maxMaps,status};
}

// Structure rehearsals use the pinned limits without fabricating a provider watch or meeting IDs.
export function jointStructureLimits(slots) {
  const counts=countPlannedMaps(slots);
  return {selectionSha256,policySha256:selection.parentPolicySha256,candidateSha256:selection.candidateSha256,
    editions:keys.map((key,i)=>({key,from:new Date(bounds[i]).toISOString(),until:new Date(bounds[i+1]).toISOString()})),
    floors:{...floors},counts,mapBudget:mapBudget(counts)};
}

export function reviewJointWindow(watch, now=Date.now()) {
  const checkedAt = instant(watch?.checkedAt);
  assert(Number.isFinite(now) && checkedAt <= now && watch?.format === 'h2-future-watch-v1' &&
    watch.scope === 'stage_catalogue_and_not_started_fixtures_only' && watch.targetOutcomesRequested === false &&
    watch.registrationPerformed === false && watch.scoringPerformed === false &&
    Array.isArray(watch.reviews) && watch.reviews.length === keys.length,'invalid_metadata_watch');
  const byKey = new Map(watch.reviews.map(row => [row?.key,row]));
  assert(keys.every(key => byKey.has(key)),'invalid_watch_editions');
  const fresh = now - checkedAt <= 86400000 && now < bounds.at(-1);
  const seen = new Set(), combined = [];
  const editions = keys.map((key,i) => {
    const row = byKey.get(key);
    assert(row.verifiedFirstStart === null && row.registrationAllowed === false && Array.isArray(row.slots),
      'invalid_metadata_review');
    const available = fresh && row.status === 'provider_schedule_pending_official_crosscheck' && row.slots.length > 0;
    if (available) for (const slot of row.slots) {
      const start = instant(slot?.scheduledAt);
      assert(typeof slot?.matchId === 'string' && /^[1-9]\d*$/.test(slot.matchId) && slot.status === 'not_started' &&
        mapMinimum.has(slot.bestOf) && start >= bounds[i] && start < bounds[i+1] && start > now,'unusable_watch_slot');
      assert(!seen.has(slot.matchId),'duplicate_observed_series');
      seen.add(slot.matchId);
      combined.push(slot);
    }
    return {key,metadataStatus:row.status,observed:available ? countPlannedMaps(row.slots) : null};
  });
  const pooled = editions.every(row => row.observed !== null) ? countPlannedMaps(combined) : null;
  return {format:'h2-joint-window-preflight-v1',evaluatedAt:new Date(now).toISOString(),
    selectionSha256,parentPolicySha256:selection.parentPolicySha256,candidateSha256:selection.candidateSha256,
    watchStatus:fresh ? 'fresh' : 'stale',watchCheckedAt:watch.checkedAt,
    coverageBasis:'unverified_provider_slots_only_not_a_complete_organizer_schedule',
    mapBudget:pooled && mapBudget(pooled),
    floors,editions,pooledObserved:pooled && {...pooled,canMeetCountFloors:pooled.series >= floors.series &&
      pooled.maxMaps >= floors.pairedMaps},
    earliestObservedStart:pooled ? combined.map(row => row.scheduledAt).sort()[0] : null,
    verifiedEarliestStart:null,
    blockers:['organizer_tier_scope_and_first_start_unverified','joint_registration_path_required'],
    registrationAllowed:false,registrationPerformed:false,outcomeCollectionAllowed:false,activationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [watchPath,output,...extra] = process.argv.slice(2);
  assert(watchPath && /^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'') && !extra.length,
    'usage: check-h2-joint-window WATCH_REPORT .tools/NEW_REPORT.json');
  const bytes = await readFile(watchPath);
  const report = {...reviewJointWindow(JSON.parse(bytes)),watchSha256:sha(bytes)};
  const body = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,body,{flag:'wx'});
  console.log(JSON.stringify({path:output,sha256:sha(body),editions:report.editions,pooledObserved:report.pooledObserved,
    mapBudget:report.mapBudget}));
}
