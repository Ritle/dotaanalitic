import assert from 'node:assert/strict';
import test from 'node:test';
import {prepareUnrevealedCohort} from '../../tools/research/prepare-unrevealed-conditional-cohort.mjs';

const digest = 'a'.repeat(64), recordedAt = '2026-12-11T03:01:00.000Z';
const cleanInventory = () => ({mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]});
const series = {
  editionId:'10',meetingId:'301',seriesId:'401',firstStartedAt:'2026-12-10T18:00:00.000Z',
  bestOf:3,mapIds:['501','502','503'],review:'unrevealed',
};
const review = (mode='bo3',targets=[series])=>({
  format:'unrevealed-conditional-cohort-review-v1',mode,fromInclusive:'2026-12-10T00:00:00.000Z',
  untilExclusive:'2026-12-14T00:00:00.000Z',editionIds:['10'],reviewedAt:'2026-12-11T03:00:00.000Z',
  metadataSha256:digest,candidateManifestSha256:digest,evaluationPolicySha256:digest,targets,
});
const prepare = (request,inventories=[cleanInventory()])=>prepareUnrevealedCohort(request,inventories,recordedAt);

test('both cohorts can select an unrevealed already started series without backdating it',()=>{
  for(const mode of ['bo3','draft_lab_h2']){
    const report = prepare(review(mode));
    assert.equal(report.rows[0].decision,'conditional_candidate');
    assert.deepEqual(report.rows[0].mapIds,series.mapIds);
    assert.equal(report.recordedAt,recordedAt);
    assert.equal(report.prospective,false);
    assert.equal(report.registered,false);
    assert.equal(report.scoringAllowed,false);
  }
});

test('exposure of one sibling or a series ID excludes the whole series in either mode',()=>{
  for(const mode of ['bo3','draft_lab_h2']) for(const hit of [
    {mapIds:['503']},{pandaScoreMeetingIds:['301']},{openDotaSeriesIds:['401']},
  ]){
    const report = prepare(review(mode),[cleanInventory(),{...cleanInventory(),...hit}]);
    assert.equal(report.candidates,0);
    assert.equal(report.rows[0].decision,'excluded_whole_series');
    assert.deepEqual(report.rows[0].mapIds,series.mapIds);
  }
});

test('unknown review waits. A reviewed started slot with no map IDs still requires membership reconciliation',()=>{
  const second = {...series,meetingId:'302',seriesId:null,mapIds:[],review:'unknown'};
  const third = {...second,meetingId:'303',review:'unrevealed'};
  const report = prepare(review('draft_lab_h2',[{...series,review:'exposed'},second,third]));
  assert.deepEqual(report.rows.map(row=>row.decision),['excluded_whole_series','awaiting_exposure_review','conditional_candidate']);
  assert.equal(report.membershipVerificationRequired,true);
});

test('rejects outcome fields, conflicting maps, and observations dated in the future',()=>{
  assert.throws(()=>prepare(review('bo3',[{...series,winnerId:'55'}])),/winnerId/);
  assert.throws(()=>prepare(review('bo3',[series,{...series,meetingId:'302',seriesId:'402'}])),/conflicting_series_membership/);
  assert.throws(()=>prepare({...review(),reviewedAt:'2026-12-11T03:02:00.000Z'}),/invalid_review_clock/);
  assert.throws(()=>prepare(review('bo3',[{...series,firstStartedAt:'2026-12-12T03:00:00.000Z'}])),/outside_reviewed_started_scope/);
});

test('model, target list and inventory are bound to the draft fingerprint',()=>{
  const original = prepare(review());
  assert.deepEqual(prepare(review()),original);
  assert.notEqual(prepare({...review(),candidateManifestSha256:'b'.repeat(64)}).fingerprint,original.fingerprint);
  assert.notEqual(prepare(review('bo3',[{...series,mapIds:['501','502']}])).fingerprint,original.fingerprint);
  assert.notEqual(prepare(review(),[{...cleanInventory(),mapIds:['700']}]).fingerprint,original.fingerprint);
});
