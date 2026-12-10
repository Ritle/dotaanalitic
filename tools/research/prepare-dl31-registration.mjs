import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readDl31SchedulePolicy} from './check-dl31-catalogs.mjs';
import {requiredRegistrationCode} from './conditional-registration.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {readPcExposureReview,readPcInventories,reconcile} from './reconcile-dl30-pc-inventories.mjs';
import {privateSwissInventory} from './register-dl30-swiss.mjs';
import {readVerifiedDl31Report} from './verify-dl31-report.mjs';

const projectRoot = fileURLToPath(new URL('../../',import.meta.url));
const handoffReportSha = '63c8674fcf6cf716f7e4e413cfb657d41f5e741afb09bcb6f3d49caf0784bd49';
const inputUsage = 'CANDIDATE LOCAL LOCAL_SHA PEER PEER_SHA [HANDOFF_DIR]';
const comparisonUsage = 'REPORT REPORT_SHA [HANDOFF_DIR]';
export const dl31ReviewUsage = 'CAPTURE REPORT_SHA '+inputUsage;
const defaultHandoffDir = '.tools/pc1-r4-intake';

async function readExclusionPackage(directory) {
  const receipt = await readFile(join(directory,'pc2-december-exposure-review-20261211.json'));
  assert.equal(sha(receipt),handoffReportSha,'handoff_report_digest_mismatch');
  const {privateSha,registrationUnionSha256} = JSON.parse(receipt);
  const [privateText,unionBytes] = await Promise.all([
    readFile(join(directory,'pc2-dl31-private-exclusions-20261211-r4.json'),'utf8'),
    readFile(join(directory,'pc2-dl31-union-20261211-r4.json')),
  ]);
  assert.equal(sha(unionBytes),registrationUnionSha256,'handoff_union_digest_mismatch');
  return {privateSha,registrationUnionSha256,privateInventory:privateSwissInventory(privateText,privateSha),
    handoffInventory:JSON.parse(unionBytes)};
}

async function compareDl31Exclusions(args) {
  assert([2,3].includes(args.length) && args.every(Boolean),'usage: compare-exclusions '+comparisonUsage);
  const [path,digest,handoffDir = defaultHandoffDir] = args;
  const {inventory,evidence} = await readPcExposureReview(path,digest);
  const {handoffInventory,registrationUnionSha256} = await readExclusionPackage(handoffDir);
  const {added} = reconcile(handoffInventory,{report:inventory});
  const addedCounts = Object.fromEntries(Object.entries(added).map(([field,ids]) => [field,ids.length]));
  return {status:Object.values(addedCounts).some(Boolean) ? 'new_ids_found' : 'no_new_ids',
    report:{capturedAt:evidence.capturedAt,sha256:evidence.sha256},
    baseline:{revision:'r4',sha256:registrationUnionSha256},addedCounts,registrationPerformed:false};
}

export async function dl31ExecutableManifest(candidatePath, executionRoot = projectRoot) {
  const {policy,policySha256,proposalSha256} = await readDl31SchedulePolicy();
  const candidateSha256 = sha(await readFile(candidatePath));
  assert.equal(candidateSha256,policy.candidate.artifactSha256,'candidate_digest_mismatch');
  const paths = [...requiredRegistrationCode,'tools/research/check-dl31-catalogs.mjs',
    'tools/research/review-dl31-schedule.mjs','tools/research/verify-dl31-report.mjs',
    'tools/research/prepare-dl31-registration.mjs','tools/research/register-dl31.mjs','tools/research/reconcile-dl30-pc-inventories.mjs',
    'tools/research/check-dl30-swiss-environment.mjs','packages/db/migrations/079_dl31_registration.sql',
    'tools/research/check-dl31-assessment.mjs','tools/research/verify-dl31-evaluation-bundle.mjs',
    'packages/db/migrations/082_dl31_assessment_reservation.sql',
    'packages/db/migrations/083_dl31_assessment_execution.sql','tools/research/dl31-assessment-execution.mjs',
    'tools/research/rehearse-dl31-score.mjs','tools/research/dl31_synthetic_score.py','tools/research/dl31_assessment_metrics.py',
    'tools/research/capture-dl31-map-details.mjs','tools/research/reconcile-dl31-final-slots.mjs',
    'tools/research/conditional-tournament-binding-v2.mjs','tools/research/exposure-ledger-core.mjs',
    'scripts/lib/evaluation-discovery-files.mjs',
    'tools/research/prepare-dl31-evaluation-scope.mjs','tools/research/player-hero-feature.mts',
    'tools/research/conditional-evaluation-files.mjs','tools/research/conditional-enrollment-files.mjs',
    'tools/research/conditional-future-source-files.mjs','tools/research/prepare-dl31-feature-input.mjs',
    'tools/research/build-dl31-source-archive.mjs','tools/research/review-dl31-series-register.mjs',
    'tools/research/prepare-dl31-series-register-draft.mjs','tools/research/prepare-dl31-enrollment-input.mjs',
    'tools/research/player_hero_fit.py','tools/research/player_hero_evaluate.py','tools/research/post_draft_fit.py',
    'tools/research/post_draft_evaluate.py','tools/research/post_draft_independent_evaluate.py',
    'tools/research/player-hero-experiment-policy.json','tools/research/post-draft-policy.json'];
  const [executionPolicy,executionProposal] = await Promise.all([
    readFile(join(executionRoot,'tools/research/player-hero-conditional-future-policy.json')),
    readFile(join(executionRoot,'tools/research/player-hero-dl31-main-event-proposal.json')),
  ]);
  assert.equal(sha(executionPolicy),policySha256,'execution_policy_digest_mismatch');
  assert.equal(sha(executionProposal),proposalSha256,'execution_proposal_digest_mismatch');
  const code = Object.fromEntries(await Promise.all(paths.sort().map(async path => {
    try { return [path,sha(await readFile(join(executionRoot,path)))]; }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('dl31_execution_file_missing: '+path);
      throw error;
    }
  })));
  return {proposalSha256,policySha256,candidateSha256,code};
}

export async function dl31MeasuredManifest(candidate, executionRoot = resolve(process.env.DL31_EXECUTION_ROOT ?? projectRoot)) {
  const manifest=await dl31ExecutableManifest(candidate,executionRoot);
  assert(process.env.DL31_PARITY_PYTHON && process.env.DL31_PARITY_RUNTIME,'dl31_parity_paths_required');
  const parity=JSON.parse(execFileSync(process.execPath,[join(executionRoot,'tools/research/check-dl30-swiss-environment.mjs'),
    resolve(process.env.DL31_PARITY_PYTHON),resolve(candidate),resolve(process.env.DL31_PARITY_RUNTIME)],
  {cwd:executionRoot,encoding:'utf8',timeout:180000,stdio:['ignore','pipe','pipe']}));
  assert.equal(parity.candidateSha256,manifest.candidateSha256,'dl31_parity_candidate_mismatch');
  const parityText=JSON.stringify(parity);
  return {...manifest,parityText,paritySha256:sha(parityText),environmentSha256:parity.environmentSha256};
}

function slotBindings(schedule) {
  if (!['schedule_fixtures_match','schedule_fixtures_pending'].includes(schedule?.status)) return null;
  const slots = schedule.fixtureComparison?.slots;
  if (!Array.isArray(slots) || !Array.isArray(schedule.series)) return null;
  if (schedule.fixtureComparison.unreferencedProviderSeries?.length ||
      slots.some(slot => !['matched','organizer_teams_pending','provider_teams_pending'].includes(slot.status) ||
        !Array.isArray(slot.candidateIds) || slot.candidateIds.length !== 1)) return null;
  const providerIds = new Set(schedule.series.map(row => row.matchId));
  const bound = slots.map(slot => ({
    slot:slot.slot,matchId:slot.candidateIds[0],teamsPending:slot.status !== 'matched',
  }));
  const mappedIds = new Set(bound.map(slot => slot.matchId));
  return slots.length > 0 && slots.length === schedule.plannedSeries && schedule.series.length === slots.length &&
    new Set(slots.map(slot => slot.slot)).size === slots.length && mappedIds.size === slots.length &&
    providerIds.size === slots.length && bound.every(slot => providerIds.has(slot.matchId)) ? bound : null;
}

function scheduleBlockers(report, slots, { proposalSha256, policySha256 }, now) {
  assert(typeof now === 'string' && Number.isFinite(Date.parse(now)) &&
    new Date(now).toISOString() === now,'invalid_review_clock');
  const {schedule} = report;
  const reasons = [];
  if (!slots) reasons.push('SCHEDULE_SLOTS_UNVERIFIED');
  if (schedule?.sampleSizePossible !== true) reasons.push('SAMPLE_SIZE_UNVERIFIED');
  if (slots && !schedule.firstScheduledAt) reasons.push('SCHEDULE_FIRST_START_UNVERIFIED');
  else if (schedule?.firstScheduledAt && now >= schedule.firstScheduledAt) reasons.push('REGISTRATION_WINDOW_CLOSED');
  if (report.checkedAt > now) reasons.push('SCHEDULE_AFTER_REVIEW');
  if (schedule && (schedule.proposalSha256 !== proposalSha256 || schedule.policySha256 !== policySha256)) {
    reasons.push('SCHEDULE_POLICY_UNVERIFIED');
  }
  return reasons;
}

function exclusionBlockers(exclusions,now) {
  const reasons = [];
  const {local,peer} = exclusions.reviews;
  if (!local || !peer || local.sha256 === peer.sha256 ||
      local.capturedAt > now || peer.capturedAt > now) reasons.push('TWO_PC_REVIEWS_REQUIRED');
  if (!exclusions.sharedRegistry?.revisions?.length) reasons.push('SHARED_REVISIONS_REQUIRED');
  return reasons;
}

// Consumes a replayed report and inventories from the two-PC reconciliation.
export function reviewDl31Registration(report, scheduleSha256, {report:exclusions,inventory}, manifest, now) {
  const schedule = report.schedule;
  const slots = slotBindings(schedule);
  const reasons = [...scheduleBlockers(report,slots,manifest,now),...exclusionBlockers(exclusions,now)];
  assert.equal(sha(JSON.stringify(inventory)),exclusions.unionSha256,'exclusions_digest_mismatch');
  const excluded = new Set(inventory.pandaScoreMeetingIds);
  const excludedSeries = (schedule?.series ?? []).map(row => row.matchId).filter(id => excluded.has(id));
  if (excludedSeries.length) reasons.push('TARGET_SERIES_ALREADY_EXPOSED');
  if (reasons.length) return {status:'unavailable',reasons,excludedSeries,digest:null,registrationPerformed:false};

  const evidence = {format:'dl31-owner-review-v2',scheduleSha256,scheduleCheckedAt:report.checkedAt,manifest,
    firstScheduledAt:schedule.firstScheduledAt,pandaScoreEditionId:report.sources.editions.ids[0],
    openDotaLeagueId:report.sources.opendota.ids[0],plannedSeries:schedule.plannedSeries,plannedMaps:schedule.plannedMaps,
    slots,exclusionUnionSha256:exclusions.unionSha256,pcReviews:exclusions.reviews,
    registryRevisions:exclusions.sharedRegistry.revisions};
  return {status:'awaiting_owner_review',reasons,digest:sha(JSON.stringify(evidence)),evidence,registrationPerformed:false};
}

function reconcileDl31Inputs(local,localSha,peer,peerSha,{privateInventory,handoffInventory}) {
  assert(process.env.RESEARCH_DATABASE_URL,'RESEARCH_DATABASE_URL required');
  return readPcInventories(local,localSha,peer,peerSha,{connectionString:process.env.RESEARCH_DATABASE_URL,
    publish:false,privateInventory,handoffInventory});
}

export async function checkDl31Inputs(args,now = new Date().toISOString()) {
  assert([5,6].includes(args.length) && args.every(Boolean),'usage: check-inputs '+inputUsage);
  const [candidate,local,localSha,peer,peerSha,handoffDir = defaultHandoffDir] = args;
  let pcReviews;
  const blocked = (stage,reasons) => ({status:'inputs_unavailable',stage,reasons,registrationPerformed:false,
    ...(pcReviews && {pcReviews})});
  let stage = 'handoff';
  try {
    const handoff = await readExclusionPackage(handoffDir);
    stage = 'exposure';
    const {report} = await reconcileDl31Inputs(local,localSha,peer,peerSha,handoff);
    pcReviews = Object.fromEntries(Object.entries(report.reviews)
      .map(([source,{capturedAt,sha256}]) => [source,{capturedAt,sha256}]));
    const reasons = exclusionBlockers(report,now);
    if (reasons.length) return blocked(stage,reasons);
    stage = 'runtime';
    const manifest = await dl31MeasuredManifest(candidate);
    return {status:'inputs_verified',registrationPerformed:false,handoffReportSha,pcReviews,
      privateSha:handoff.privateSha,exclusionUnionSha256:report.unionSha256,
      exclusionCounts:report.total,registryRevisionCount:report.sharedRegistry.revisions.length,
      candidateSha256:manifest.candidateSha256,environmentSha256:manifest.environmentSha256,
      evaluatorFiles:Object.keys(manifest.code).length};
  } catch (error) {
    // Report check names without echoing environment values, query output or inventory contents.
    const message = error.message.split('\n')[0];
    const reasons = ['handoff_report_digest_mismatch','handoff_union_digest_mismatch','private_exposure_changed',
      'candidate_digest_mismatch','dl31_parity_paths_required','RESEARCH_DATABASE_URL required','invalid_RESEARCH_DATABASE_URL',
      'same report supplied for both PCs'];
    const reason = reasons.includes(message) ? message
      : message.startsWith('digest mismatch: ') ? 'source_digest_mismatch'
      : message.startsWith('shared_research_registry_failed: ') ? 'shared_registry_unavailable'
      : error.code === 'ENOENT' || message.startsWith('dl31_execution_file_missing:') ? 'input_file_missing'
      : stage === 'runtime' ? 'evaluator_verification_failed' : 'input_verification_failed';
    return blocked(stage,[reason]);
  }
}

export async function prepareDl31OwnerReview(args, now) {
  const scheduleOnly = args.length === 3 && args[0] === 'check-schedule';
  const [capture,reportSha,candidate,local,localSha,peer,peerSha,handoffDir = defaultHandoffDir] =
    scheduleOnly ? args.slice(1) : args;
  assert(scheduleOnly || (args[0] !== 'check-schedule' && [7,8].includes(args.length) && args.every(Boolean)),
    'usage: prepare-dl31-registration.mjs check-schedule CAPTURE REPORT_SHA | check-inputs '+inputUsage+
    ' | compare-exclusions '+comparisonUsage+' | '+dl31ReviewUsage);
  const report = await readVerifiedDl31Report(capture,reportSha);
  const policy = await readDl31SchedulePolicy();
  const reasons = scheduleBlockers(report,slotBindings(report.schedule),policy,now);
  if (scheduleOnly) {
    return {status: reasons.length ? 'schedule_unavailable' : 'schedule_ready_for_package_preparation',
      catalogStatus: report.status, catalogIds: Object.fromEntries(
        Object.entries(report.sources).map(([name, source]) => [name, source.ids])),
      firstScheduledAt: report.schedule?.firstScheduledAt ?? null, reasons,
      digest: null, registrationPerformed: false};
  }
  if (reasons.length) {
    return {status:'unavailable',reasons,digest:null,registrationPerformed:false};
  }
  const handoff = await readExclusionPackage(handoffDir);
  assert(process.env.RESEARCH_DATABASE_URL,'RESEARCH_DATABASE_URL required');
  const manifest = await dl31MeasuredManifest(candidate);
  const exclusions = await reconcileDl31Inputs(local,localSha,peer,peerSha,handoff);
  const review = reviewDl31Registration(report,reportSha,exclusions,{...manifest,privateSha:handoff.privateSha,handoffReportSha},now);
  return review.evidence ? {...review,inventoryText:JSON.stringify(exclusions.inventory)} : review;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  let result;
  if (args[0] === 'check-inputs') result = await checkDl31Inputs(args.slice(1));
  else if (args[0] === 'compare-exclusions') result = await compareDl31Exclusions(args.slice(1));
  else result = await prepareDl31OwnerReview(args,new Date().toISOString());
  const {inventoryText,...summary} = result;
  console.log(JSON.stringify(summary,null,2));
  if (summary.status === 'inputs_unavailable') process.exitCode = 1;
}
