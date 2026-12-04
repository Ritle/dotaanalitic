import assert from 'node:assert/strict';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {registerDraftBytes,replayDl31RegisterDraft} from './prepare-dl31-series-register-draft.mjs';
import {sha} from './exposure-ledger-core.mjs';

const hash=z.string().regex(/^[a-f0-9]{64}$/);
const ReviewFiles=z.object({draftPath:z.string().min(1),decisionPath:z.string().min(1),decisionSha256:hash}).strict();
const OwnerDecision=z.object({format:z.literal('dl31-series-register-owner-decision-v1'),
  decision:z.literal('approve_for_enrollment'),syntheticOnly:z.boolean(),draftSha256:hash,reviewedAt:z.iso.datetime({precision:3}),
  useOpenDotaTimesForMapIds:z.array(z.string().regex(/^[1-9]\d{0,18}$/)).max(5000)}).strict();

export function reviewDl31Register(draft,latestObservation,decision,decisionSha256) {
  const approved=OwnerDecision.parse(decision);
  assert(approved.syntheticOnly===draft.syntheticOnly,'dl31_register_review_scope_mismatch');
  assert(sha(registerDraftBytes(draft))===approved.draftSha256,'dl31_register_draft_replay_mismatch');
  assert(approved.reviewedAt>=latestObservation,'dl31_register_review_before_sources');
  assert(draft.syntheticOnly || approved.reviewedAt<=new Date().toISOString(),'dl31_register_review_in_future');
  const series=[],clockMapIds=[];
  for (const slot of draft.slots) {
    if (slot.technicalNoMaps) continue;
    assert(slot.nativeSeriesId && slot.completedAt && slot.reasons.every(reason=>
      reason==='PANDASCORE_TIMES_UNAVAILABLE' || reason==='PROVIDER_TIMES_DIFFER'),'dl31_register_unresolved_slot');
    for (const map of slot.maps) {
      if (map.startDifferenceMs!==0 || map.completionDifferenceMs!==0) clockMapIds.push(map.mapId);
    }
    series.push({nativeSeriesId:slot.nativeSeriesId,state:'finished',mapIds:slot.mapIds,completedAt:slot.completedAt});
  }
  assert.deepEqual([...approved.useOpenDotaTimesForMapIds].sort(),clockMapIds.sort(),'dl31_register_clock_decision_mismatch');
  const rawBody=JSON.stringify({format:'reviewed-native-event-register-v1',editionKey:draft.editionKey,
    leagueId:draft.leagueId,stage:draft.stage,closed:true,series});
  return {reviewedAt:approved.reviewedAt,evidenceRef:'dl31-owner-decision/'+decisionSha256+'/draft/'+approved.draftSha256,
    rawBody,bodySha256:sha(rawBody)};
}

export async function readDl31RegisterReview(prepared,references,privatePath) {
  const files=ReviewFiles.parse(references);
  const {data}=await bounded(await privatePath(files.decisionPath),262144,files.decisionSha256);
  const approved=OwnerDecision.parse(data);
  await bounded(await privatePath(files.draftPath),8388608,approved.draftSha256);
  const details=prepared.manifest.sources.details;
  const {draft,latestObservation}=await replayDl31RegisterDraft(prepared.scope,await privatePath(details.path),
    details.sha256,prepared.archive.syntheticOnly);
  return reviewDl31Register(draft,latestObservation,approved,files.decisionSha256);
}
