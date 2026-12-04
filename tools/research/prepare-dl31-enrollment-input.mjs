import assert from 'node:assert/strict';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {EvaluationDiscoveryEntrySchema,EvaluationDiscoveryRowsSchema} from '../../packages/contracts/dist/index.js';
import {EnrollmentInputSchema,verifyConditionalEnrollment} from './conditional-enrollment.mjs';
import {sha} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const Evidence = z.object({
  format:z.literal('dl31-enrollment-evidence-v1'),syntheticOnly:z.boolean(),
  reportSha256:z.string().regex(/^[a-f0-9]{64}$/),
  pages:z.array(EvaluationDiscoveryEntrySchema).max(199),
  register:EnrollmentInputSchema.shape.registers.element
}).strict();
const sameIds = (actual,expected,reason)=>assert.deepEqual([...actual].sort(),[...expected].sort(),reason);

export function buildDl31EnrollmentInput(scope,archive,features,first,firstBody,rawEvidence) {
  const evidence = Evidence.parse(rawEvidence);
  assert(evidence.reportSha256===scope.reportSha256 && evidence.syntheticOnly===archive.syntheticOnly,
    'dl31_enrollment_evidence_scope_mismatch');
  assert(first.archiveSha256===scope.sourceSha256.firstArchive && first.registrationSha256===scope.receiptSha256 &&
    first.leagueId===scope.leagueId && sha(firstBody)===first.bodySha256,'dl31_enrollment_first_archive_mismatch');
  const endpoint = '/leagues/'+scope.leagueId+'/matches';
  const pages = [{sequence:0,status:'captured',endpoint,rawBody:firstBody,payloadSha256:first.bodySha256,
    fetchedAt:first.observedAt},...evidence.pages];
  for (const page of pages) {
    assert(!page.endpoint.startsWith('/leagues/') || page.endpoint===endpoint,'dl31_enrollment_foreign_league_page');
    if (page.status==='captured') {
      assert(sha(page.rawBody)===page.payloadSha256,'dl31_enrollment_page_hash_mismatch');
      const observed=Date.parse(page.fetchedAt);
      assert(EvaluationDiscoveryRowsSchema.parse(JSON.parse(page.rawBody)).every(r=>
        r.start_time===null || r.start_time*1000<=observed),'dl31_enrollment_map_after_page');
    }
  }
  const register = evidence.register;
  assert(sha(register.rawBody)===register.bodySha256,'dl31_enrollment_register_hash_mismatch');
  const snapshotAt = [archive.recordedAt,register.reviewedAt,...pages.map(p=>p.fetchedAt??p.failedAt)].sort().at(-1);
  assert(archive.syntheticOnly || snapshotAt<=new Date().toISOString(),'dl31_enrollment_future_evidence');
  assert(register.reviewedAt>=scope.window.until,'dl31_enrollment_register_before_window_end');
  const input = EnrollmentInputSchema.parse({format:'conditional-enrollment-input-v1',syntheticOnly:archive.syntheticOnly,
    snapshotAt,window:scope.window,scope:[{editionKey:proposal.scope.edition,leagueId:scope.leagueId}],pages,
    registers:[register],preparedTargetIds:archive.targetMapIds,
    exposure:{mapIds:features.exposure.mapIds,seriesKeys:features.exposure.seriesKeys}});
  const checked = verifyConditionalEnrollment(input,archive);
  if (!checked.denominatorComplete) throw Error('dl31_enrollment_incomplete_'+checked.reasons.join('_').toLowerCase());
  sameIds(checked.rows.filter(r=>r.denominatorCandidate).map(r=>r.matchId),scope.playedMapIds,
    'dl31_enrollment_played_maps_changed');
  sameIds(checked.rows.filter(r=>r.verifiedProMap).map(r=>r.matchId),scope.playedMapIds,
    'dl31_enrollment_verified_maps_changed');
  const played = checked.series.filter(s=>s.mapIds.length);
  const byKey = new Map(played.map(s=>[s.seriesKey,s]));
  sameIds(played.map(s=>s.seriesKey),features.series.map(s=>s.seriesKey),'dl31_enrollment_series_changed');
  for (const series of features.series) {
    const registered = byKey.get(series.seriesKey);
    assert(registered.state==='finished','dl31_enrollment_series_unfinished');
    sameIds(registered.mapIds,series.mapIds,'dl31_enrollment_series_members_changed');
    assert(registered.completedAt && String(BigInt(Date.parse(registered.completedAt))*1000n)===series.completedAtUs,
      'dl31_enrollment_series_completion_changed');
  }
  sameIds(checked.rows.filter(r=>r.eligible).map(r=>r.matchId),archive.targetMapIds,
    'dl31_enrollment_eligible_maps_changed');
  return input;
}
