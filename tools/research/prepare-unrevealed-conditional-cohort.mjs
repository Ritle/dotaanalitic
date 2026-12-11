import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {registrationDigest} from './conditional-registration.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const clock = z.iso.datetime({precision:3});
const id = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value=>BigInt(value)<=9223372036854775807n);
const inventorySchema = z.object({
  mapIds:z.array(id),openDotaSeriesIds:z.array(id),pandaScoreMeetingIds:z.array(id),
}).strict();
const target = z.object({
  editionId:id,meetingId:id.nullable(),seriesId:id.nullable(),firstStartedAt:clock,bestOf:z.literal([1,2,3,5]),
  mapIds:z.array(id).max(5),review:z.enum(['unrevealed','exposed','unknown']),
}).strict().refine(row=>row.meetingId !== null || row.seriesId !== null,'series_id_required');
const requestSchema = z.object({
  format:z.literal('unrevealed-conditional-cohort-review-v1'),
  mode:z.enum(['bo3','draft_lab_h2']),fromInclusive:clock,untilExclusive:clock,
  editionIds:z.array(id).min(1),reviewedAt:clock,
  // Hashes bind the source review and the fixed model/feature/evaluation settings.
  metadataSha256:hash,candidateManifestSha256:hash,evaluationPolicySha256:hash,targets:z.array(target).min(1),
}).strict();

export function prepareUnrevealedCohort(rawRequest,rawInventories,recordedAt) {
  const request = requestSchema.parse(rawRequest);
  clock.parse(recordedAt);
  assert(request.fromInclusive < request.untilExclusive && request.reviewedAt <= recordedAt,'invalid_review_clock');
  const editions = new Set(request.editionIds);
  assert.equal(editions.size,request.editionIds.length,'duplicate_edition');
  const inventories = z.array(inventorySchema).min(1).parse(rawInventories);
  const exposure = Object.fromEntries(Object.keys(inventories[0]).map(field=>
    [field,new Set(inventories.flatMap(inventory=>inventory[field]))]));
  const claims = {meetings:new Set(),series:new Set(),maps:new Set()};
  function claim(set,value) {
    if (value === null) return;
    assert(!set.has(value),'duplicate_or_conflicting_series_membership');
    set.add(value);
  }
  const rows = request.targets.map(row=>{
    assert(editions.has(row.editionId) && row.firstStartedAt >= request.fromInclusive &&
      row.firstStartedAt < request.untilExclusive && row.firstStartedAt <= request.reviewedAt,
      'outside_reviewed_started_scope');
    assert(request.mode !== 'bo3' || row.bestOf === 3,'bo3_format_required');
    assert(row.mapIds.length <= row.bestOf,'map_count_exceeds_format');
    claim(claims.meetings,row.meetingId);
    claim(claims.series,row.seriesId);
    for (const mapId of row.mapIds) claim(claims.maps,mapId);
    const {hits,status} = screenExposure(row,exposure);
    const decision = row.review === 'exposed' || status === 'excluded_whole_series' ? 'excluded_whole_series' :
      row.review === 'unrevealed' ? 'conditional_candidate' : 'awaiting_exposure_review';
    return {...row,decision,hits};
  });
  const body = {format:'unrevealed-conditional-cohort-draft-v1',mode:request.mode,recordedAt,
    cohort:'conditional_outcomes_unrevealed_at_selection',prospective:false,
    scope:{fromInclusive:request.fromInclusive,untilExclusive:request.untilExclusive,editionIds:request.editionIds},
    inputSha256:registrationDigest(request),exposureSha256:registrationDigest(inventories),
    candidateManifestSha256:request.candidateManifestSha256,evaluationPolicySha256:request.evaluationPolicySha256,
    candidates:rows.filter(row=>row.decision === 'conditional_candidate').length,rows,
    membershipVerificationRequired:true,preOutcomeRegistryWitnessRequired:true,
    registered:false,scoringAllowed:false,activationAllowed:false};
  return {...body,fingerprint:registrationDigest(body)};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [reviewPath,output,...inventoryPaths] = process.argv.slice(2);
  assert(reviewPath && /^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'') && inventoryPaths.length,
    'usage: prepare-unrevealed-conditional-cohort REVIEW .tools/NEW_DRAFT.json INVENTORY [INVENTORY ...]');
  const [review,...inventories] = await Promise.all([reviewPath,...inventoryPaths].map(path=>readFile(path)));
  const parsed = inventories.map(bytes=>JSON.parse(bytes));
  const report = {...prepareUnrevealedCohort(JSON.parse(review),parsed.map(doc=>doc.inventory??doc),new Date().toISOString()),
    sourceReviewSha256:sha(review),sourceInventorySha256:inventories.map(sha)};
  const body = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,body,{flag:'wx'});
  console.log(JSON.stringify({output,sha256:sha(body),mode:report.mode,candidates:report.candidates,registered:report.registered}));
}
