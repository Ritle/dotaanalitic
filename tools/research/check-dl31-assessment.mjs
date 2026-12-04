import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {dl31MeasuredManifest} from './prepare-dl31-registration.mjs';
import {checkDl31DetailRegistration,readDl31DetailScope} from './capture-dl31-map-details.mjs';
import {verifyDl31EvaluationBundle} from './verify-dl31-evaluation-bundle.mjs';
import {readDl31Registration} from './reconcile-dl31-final-slots.mjs';
import {executeDl31Assessment,readDl31Execution} from './dl31-assessment-execution.mjs';
import {prepareDl31JournalScorer} from './rehearse-dl31-score.mjs';
import {sha} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};
import policy from './player-hero-conditional-future-policy.json' with {type:'json'};

const utc=z.iso.datetime({precision:3}),hash=z.string().regex(/^[a-f0-9]{64}$/);
const root=resolve(import.meta.dirname,'../..');
async function pinned(path,pin) {
  return (await bounded(resolve(root,path),32*1024*1024,hash.parse(pin))).data;
}

export function checkAssessmentClock(registration,checkedAt) {
  utc.parse(checkedAt);
  if (!registration) return 'registration_required';
  const {evidence,receiptSha256,registeredAt}=registration;
  assert(evidence.format==='dl31-owner-review-v2' && sha(JSON.stringify(evidence))===receiptSha256,
    'dl31_registration_digest_mismatch');
  [registeredAt,evidence.scheduleCheckedAt,evidence.firstScheduledAt].forEach(value=>utc.parse(value));
  assert(evidence.scheduleCheckedAt<=registeredAt && registeredAt<evidence.firstScheduledAt &&
    evidence.firstScheduledAt>=proposal.window.fromInclusive && evidence.firstScheduledAt<proposal.window.untilExclusive &&
    registeredAt<=checkedAt,'dl31_registration_clock_mismatch');
  return checkedAt<proposal.window.assessmentAt?'assessment_not_due':'assessment_due';
}

export function checkAssessmentExecutable(registered,current) {
  for (const key of ['candidateSha256','proposalSha256','policySha256','environmentSha256']) {
    assert(hash.safeParse(current[key]).success && registered[key]===current[key],'dl31_assessment_'+key+'_mismatch');
  }
  assert.deepEqual(registered.code,current.code,'dl31_assessment_code_mismatch');
  assert(sha(registered.parityText)===registered.paritySha256 && registered.paritySha256===current.paritySha256 &&
    sha(current.parityText)===current.paritySha256,'dl31_assessment_parity_mismatch');
}

export function checkAssessmentCohort(cohort,registration) {
  assert.deepEqual(cohort.scope,[{editionKey:proposal.scope.edition,leagueId:registration.evidence.openDotaLeagueId}],
    'dl31_assessment_cohort_scope_mismatch');
  assert(cohort.window.fromAt===proposal.window.fromInclusive && cohort.window.until===proposal.window.untilExclusive,
    'dl31_assessment_cohort_window_mismatch');
  for (const row of cohort.rows) {
    const startedAt=utc.parse(row.startedAt);
    assert(startedAt>registration.registeredAt && startedAt>=cohort.window.fromAt && startedAt<cohort.window.until,
      'dl31_assessment_map_start_mismatch');
  }
}

// The replay has already established one canonical OpenDota series per played slot.
export function checkRegisteredExclusions(slots,rows,inventory) {
  const knownMaps=new Set(inventory.mapIds),knownMeetings=new Set(inventory.pandaScoreMeetingIds);
  const knownSeries=new Set(inventory.openDotaSeriesIds.map(id=>JSON.stringify(['opendota',id])));
  const seriesByMap=new Map(rows.map(row=>[row.matchId,row.seriesKey]));
  for (const slot of slots) {
    const hit=knownMeetings.has(slot.pandaScoreMeetingId) ||
      slot.mapIds.some(id=>knownMaps.has(id) || knownSeries.has(seriesByMap.get(id)));
    assert(!hit || slot.excludedWholeSeries,'dl31_registered_exclusion_missing');
  }
}

async function databaseSnapshot(db) {
  return db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute(async tx=>{
    const {rows:[row]}=await sql`SELECT conditional_real_registration_clock() AS checked_at,
      (SELECT digest FROM dl31_registration_receipts WHERE singleton) AS digest`.execute(tx);
    const checkedAt=row.checked_at.toISOString();
    const registration=row.digest ? await readDl31Registration(tx,row.digest) : null;
    assert(!row.digest || registration,'dl31_registered_owner_unavailable');
    const result={format:'dl31-assessment-clock-v1',status:checkAssessmentClock(registration,checkedAt),
      checkedAt,assessmentAt:proposal.window.assessmentAt,registrationSha256:row.digest,
      scoringPerformed:false,evaluationAllowed:false};
    return {registration,result};
  });
}

async function readReservation(db,registrationSha256) {
  const {rows:[row]}=await sql`SELECT * FROM dl31_assessment_reservations
    WHERE registration_sha256=${registrationSha256}`.execute(db);
  return row;
}

function reservationReceipt(row,reportSha,bundleSha,created) {
  assert(row.report_sha256===reportSha && row.bundle_sha256===bundleSha,'dl31_assessment_reservation_conflict');
  return {format:'dl31-assessment-reservation-v1',status:created?'assessment_reserved':'assessment_already_reserved',
    runId:row.run_id,registrationSha256:row.registration_sha256,reportSha256:row.report_sha256,bundleSha256:row.bundle_sha256,
    checkedAt:row.checked_at.toISOString(),reservedAt:row.reserved_at.toISOString(),scoringPerformed:false,evaluationAllowed:false};
}

// Called only after verifyPackage has replayed the registered, non-synthetic inputs.
export async function reserveVerifiedAssessment(db,verified) {
  assert(verified.status==='registered_inputs_verified' && verified.syntheticOnly===false,'dl31_verified_package_required');
  return db.transaction().setIsolationLevel('read committed').execute(async tx=>{
    await sql`SET LOCAL synchronous_commit = 'on'`.execute(tx);
    const {registrationSha256,reportSha256,bundleSha256,candidateSha256,environmentSha256,checkedAt}=verified;
    const {rows:[inserted]}=await sql`INSERT INTO dl31_assessment_reservations
      (registration_sha256,report_sha256,bundle_sha256,candidate_sha256,environment_sha256,checked_at)
      VALUES (${registrationSha256},${reportSha256},${bundleSha256},${candidateSha256},${environmentSha256},${checkedAt}::timestamptz)
      ON CONFLICT (registration_sha256) DO NOTHING RETURNING *`.execute(tx);
    // A concurrent winner is visible in the next READ COMMITTED statement.
    const row=inserted ?? await readReservation(tx,registrationSha256);
    return reservationReceipt(row,reportSha256,bundleSha256,Boolean(inserted));
  });
}

async function databaseCommand(mode,args) {
  const readRun=mode==='execution-status' || mode==='execution-result';
  const rehearseRun=mode==='rehearse-run';
  const run=rehearseRun || mode==='execute-run';
  if (readRun || run) assert(args.length===(run?5:1) && z.uuid().safeParse(args[0]).success,'dl31_run_arguments_required');
  else if (mode==='status') assert(!args.length,'dl31_status_takes_no_arguments');
  else assert(args.length===4,'dl31_package_arguments_required');
  assert(process.env.DATABASE_URL,'dl31_database_url_required');
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    if (readRun) return await readDl31Execution(db,args[0],mode==='execution-result');
    const {registration,result}=await databaseSnapshot(db);
    if (mode==='status' || result.status!=='assessment_due') return result;
    if (run) {
      if (rehearseRun) {
        const {rows:[database]}=await sql`SELECT current_database() AS name`.execute(db);
        assert(/^codex_ingest_[a-f0-9]{12}$/.test(database.name),'dl31_fixture_database_required');
      }
      const [runId,...files]=args;
      const state=await readDl31Execution(db,runId);
      if (state.status==='assessment_reservation_missing') return state;
      assert(state.registrationSha256===result.registrationSha256 && state.reportSha256===files[1] &&
        state.bundleSha256===files[3],'dl31_execution_inputs_changed');
      if (state.startedAt) {
        assert(state.syntheticOnly===rehearseRun,'dl31_execution_mode_changed');
        return state;
      }
      const verified=await verifyPackage(registration,{...result,syntheticOnly:rehearseRun},files);
      const scorer=await prepareDl31JournalScorer(files[2],files[3],verified);
      assert(scorer.candidateSha256===verified.candidateSha256 && scorer.environmentSha256===verified.environmentSha256,
        'dl31_execution_manifest_changed');
      return await executeDl31Assessment(db,runId,verified,({startedAt})=>{
        assert(checkAssessmentClock(registration,startedAt)==='assessment_due' && startedAt>=verified.checkedAt,
          'dl31_execution_clock_invalid');
        const report=scorer.journalReport();
        if (!rehearseRun) report.registration={runId,registrationSha256:verified.registrationSha256,
          registeredAt:registration.registeredAt,firstScheduledAt:registration.evidence.firstScheduledAt,assessedAt:startedAt};
        return JSON.stringify(report,null,2)+'\n';
      });
    }
    if (mode==='reserve') {
      const saved=await readReservation(db,result.registrationSha256);
      if (saved) return reservationReceipt(saved,args[1],args[3],false);
    }
    const verified=await verifyPackage(registration,{...result,format:'dl31-assessment-preflight-v1',syntheticOnly:false},args);
    return mode==='reserve' ? await reserveVerifiedAssessment(db,verified) : verified;
  } finally { await db.destroy(); }
}

async function main() {
  const [mode,...args]=process.argv.slice(2);
  if (['status','verify','reserve','execution-status','execution-result','rehearse-run','execute-run'].includes(mode)) return databaseCommand(mode,args);
  assert(mode==='rehearse' && args.length===7,'dl31_assessment_arguments_required');
  const [receiptFile,receiptPin,checkedAt,...files]=args;
  const envelope=await pinned(receiptFile,receiptPin);
  assert(envelope.format==='dl31-synthetic-receipt-v1' && envelope.syntheticOnly===true,'dl31_synthetic_receipt_required');
  const {registration}=envelope;
  const result={format:'dl31-assessment-preflight-v1',syntheticOnly:true,checkedAt,assessmentAt:proposal.window.assessmentAt,
    receiptFileSha256:receiptPin,registrationSha256:registration?.receiptSha256??null,scoringPerformed:false,evaluationAllowed:false};
  const status=checkAssessmentClock(registration,checkedAt);
  if (status!=='assessment_due') return {...result,status};
  return verifyPackage(registration,result,files);
}

async function verifyPackage(registration,result,[report,reportSha,directory,bundleSha]) {
  const {syntheticOnly,checkedAt}=result;
  const bundle=await pinned(join(directory,'manifest.json'),bundleSha);
  assert(bundle.syntheticOnly===syntheticOnly,syntheticOnly?'dl31_synthetic_bundle_required':'dl31_real_bundle_required');
  const scope=await readDl31DetailScope(resolve(root,report),reportSha);
  const registered=registration.evidence.manifest;
  checkDl31DetailRegistration(scope,registration,registered);
  assert(bundle.candidate.sha256===registered.candidateSha256 && bundle.policySha256===registered.policySha256,
    'dl31_assessment_bundle_model_mismatch');
  const measured=await dl31MeasuredManifest(resolve(root,policy.candidate.artifactPath));
  checkAssessmentExecutable(registered,measured);
  const binding=await verifyDl31EvaluationBundle(report,reportSha,directory,bundleSha);
  assert(binding.syntheticOnly===syntheticOnly,'dl31_assessment_source_mode_mismatch');
  const cohort=await pinned(join(directory,'cohort.json'),bundle.artifacts['cohort.json']);
  checkAssessmentCohort(cohort,registration);
  if (!syntheticOnly) checkRegisteredExclusions(scope.series,cohort.rows,registration.inventory);
  const {source,enrollment}=bundle.parents;
  const sourceManifest=await pinned(join(source.directory,'manifest.json'),source.manifestSha256);
  const features=await pinned(sourceManifest.sources.input.path,sourceManifest.sources.input.sha256);
  assert(features.inventorySourceSha256===reportSha && features.series.every(s=>s.sourceSha256===reportSha),
    'dl31_assessment_report_binding_mismatch');
  const enrollmentManifest=await pinned(join(enrollment.directory,'manifest.json'),enrollment.manifestSha256);
  const input=await pinned(enrollmentManifest.sources.input.path,enrollmentManifest.sources.input.sha256);
  const observedAt=scope.exposure.shared.observedAt;
  assert(utc.parse(input.snapshotAt)<=checkedAt && (observedAt ? observedAt<=checkedAt : syntheticOnly),
    'dl31_assessment_evidence_after_check');
  assert(input.registers.length===1 && /^dl31-owner-decision\/[a-f0-9]{64}\/draft\/[a-f0-9]{64}$/.test(input.registers[0].evidenceRef),
    'dl31_reviewed_register_required');
  return {...result,status:syntheticOnly?'synthetic_inputs_verified':'registered_inputs_verified',reportSha256:reportSha,bundleSha256:bundleSha,
    archiveSha256:binding.archiveSha256,candidateSha256:measured.candidateSha256,environmentSha256:measured.environmentSha256,
    registeredCodeFiles:Object.keys(measured.code).length,playedMaps:binding.playedMapCount,pairedMaps:binding.pairedMaps};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main().then(result=>{
    console.log(JSON.stringify(result,null,2));
    if(['assessment_not_due','registration_required','assessment_reservation_missing','assessment_started_result_unknown'].includes(result.status)
      || (process.argv[2]==='execution-result' && result.status!=='assessment_result_saved')) process.exitCode=2;
  }).catch(error=>{
    console.error(JSON.stringify({status:'assessment_blocked',reason:/^[a-zA-Z0-9_]+$/.test(error.message)?error.message:'invalid_assessment_inputs'}));
    process.exitCode=1;
  });
}
