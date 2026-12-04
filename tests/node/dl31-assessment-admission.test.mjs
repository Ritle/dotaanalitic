import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {checkAssessmentClock,checkAssessmentCohort,checkAssessmentExecutable,checkRegisteredExclusions} from '../../tools/research/check-dl31-assessment.mjs';

const evidence={format:'dl31-owner-review-v2',scheduleCheckedAt:'2027-01-17T00:00:00.000Z',
  firstScheduledAt:'2027-01-20T01:00:00.000Z'};
const registration={receiptSha256:sha(JSON.stringify(evidence)),registeredAt:'2027-01-18T00:00:00.000Z',evidence};

test('a registered map, meeting or native series requires the entire slot to be marked excluded',()=>{
  const slot={mapIds:['21','22'],pandaScoreMeetingId:'7',excludedWholeSeries:false};
  const rows=slot.mapIds.map(matchId=>({matchId,seriesKey:'["opendota","30"]'}));
  const empty={mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
  checkRegisteredExclusions([slot],rows,empty);
  for (const match of [{mapIds:['22']},{pandaScoreMeetingIds:['7']},{openDotaSeriesIds:['30']}]) {
    const inventory={...empty,...match};
    assert.throws(()=>checkRegisteredExclusions([slot],rows,inventory),/registered_exclusion_missing/);
    checkRegisteredExclusions([{...slot,excludedWholeSeries:true}],rows,inventory);
  }
});
const manifest={policySha256:sha('policy'),proposalSha256:sha('proposal'),candidateSha256:sha('model'),
  code:{'tools/research/conditional_future_evaluate.py':sha('code')},environmentSha256:sha('environment'),
  parityText:'synthetic comparison',paritySha256:sha('synthetic comparison')};

test('DL31 admission requires a receipt before the first start and opens at the exact assessment instant',()=>{
  assert.equal(checkAssessmentClock(registration,'2027-02-08T23:59:59.999Z'),'assessment_not_due');
  assert.equal(checkAssessmentClock(registration,'2027-02-09T00:00:00.000Z'),'assessment_due');
  assert.equal(checkAssessmentClock(null,'2027-02-09T00:00:00.000Z'),'registration_required');
  assert.throws(()=>checkAssessmentClock({...registration,registeredAt:evidence.firstScheduledAt},'2027-02-09T00:00:00.000Z'),/registration_clock/);
  assert.throws(()=>checkAssessmentClock({...registration,evidence:{...evidence,plannedSeries:2}},'2027-02-09T00:00:00.000Z'),/registration_digest/);
});

test('candidate, proposal, complete code set, runtime parity and local environment must match registration',()=>{
  checkAssessmentExecutable({...manifest,privateSha:sha('private')},manifest);
  for (const key of ['candidateSha256','policySha256','proposalSha256','environmentSha256','paritySha256']) {
    assert.throws(()=>checkAssessmentExecutable(manifest,{...manifest,[key]:sha('replacement')}),/mismatch/);
  }
  for (const code of [{},{...manifest.code,extra:sha('extra')},{'tools/research/conditional_future_evaluate.py':sha('new')}]) {
    assert.throws(()=>checkAssessmentExecutable(manifest,{...manifest,code}),/code_mismatch/);
  }
  assert.throws(()=>checkAssessmentExecutable({...manifest,parityText:'edited'},manifest),/parity_mismatch/);
});

test('even excluded maps must start within the registered window and strictly after registration',()=>{
  const registered={registeredAt:'2027-01-19T10:00:00.000Z',evidence:{openDotaLeagueId:'300'}};
  const cohort={scope:[{editionKey:'DreamLeague Season 31',leagueId:'300'}],
    window:{fromAt:'2027-01-19T00:00:00.000Z',until:'2027-02-02T00:00:00.000Z'},
    rows:[{startedAt:evidence.firstScheduledAt,pairedEligible:true}]};
  checkAssessmentCohort(cohort,registered);
  for (const startedAt of [registered.registeredAt,'2027-01-19T09:00:00.000Z',cohort.window.until]) {
    assert.throws(()=>checkAssessmentCohort({...cohort,rows:[...cohort.rows,{startedAt,pairedEligible:false}]},registered),/map_start/);
  }
  assert.throws(()=>checkAssessmentCohort({...cohort,scope:[]},registered),/scope_mismatch/);
  assert.throws(()=>checkAssessmentCohort({...cohort,window:{...cohort.window,fromAt:registered.registeredAt}},registered),/window_mismatch/);
});
