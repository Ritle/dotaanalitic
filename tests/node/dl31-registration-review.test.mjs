import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {reviewDl31Registration} from '../../tools/research/prepare-dl31-registration.mjs';

const now = '2027-01-19T13:05:00.000Z';

function fixture() {
  const manifest = {proposalSha256:sha('proposal'),policySha256:sha('policy'),candidateSha256:sha('synthetic')};
  const series = Array.from({length:25},(_,index) => ({matchId:String(101+index)}));
  const report = {
    checkedAt:'2027-01-19T13:04:00.000Z',sources:{editions:{ids:['700']},opendota:{ids:['900']}},
    schedule:{status:'schedule_fixtures_pending',firstScheduledAt:'2027-01-20T11:00:00.000Z',
      plannedSeries:25,plannedMaps:{min:50,max:51},sampleSizePossible:true,
      proposalSha256:manifest.proposalSha256,policySha256:manifest.policySha256,series,
      fixtureComparison:{unreferencedProviderSeries:[],slots:series.map(({matchId},index) => ({
        slot:'Slot '+index,status:index===24 ? 'organizer_teams_pending' : 'matched',candidateIds:[matchId],
      }))}},
  };
  const inventory = {mapIds:['800'],openDotaSeriesIds:['901'],pandaScoreMeetingIds:['100']};
  const exclusions = {inventory,report:{unionSha256:sha(JSON.stringify(inventory)),
    sharedRegistry:{revisions:[sha('registry')]},
    reviews:{local:{sha256:sha('pc1'),capturedAt:now},peer:{sha256:sha('pc2'),capturedAt:now}}}};
  return {report,manifest,exclusions};
}

function review({report,manifest,exclusions},at=now) {
  return reviewDl31Registration(report,sha('schedule'),exclusions,manifest,at);
}

test('prepares immutable evidence for approval and preserves the pending team flag on a uniquely bound slot', () => {
  const input = fixture();
  const result = review(input);
  assert.equal(result.status,'awaiting_owner_review');
  assert.equal(result.registrationPerformed,false);
  assert.equal(result.digest,sha(JSON.stringify(result.evidence)));
  assert.equal(result.evidence.exclusionUnionSha256,input.exclusions.report.unionSha256);
  assert.deepEqual(result.evidence.slots.at(-1),{slot:'Slot 24',matchId:'125',teamsPending:true});
  assert.deepEqual(result,review(input));
});

test('rejects unverified and incomplete slot mappings even when the totals match', () => {
  for (const change of [
    ({slots}) => slots.pop(),
    ({slots}) => slots[24].candidateIds.push('124'),
    ({slots}) => { slots[24].candidateIds=['124']; },
    ({slots}) => { slots[24].slot=slots[23].slot; },
    ({slots}) => { slots[24].status='missing_provider_series'; },
    ({unreferencedProviderSeries}) => unreferencedProviderSeries.push('126'),
  ]) {
    const input=fixture();
    change(input.report.schedule.fixtureComparison);
    const result=review(input);
    assert.deepEqual(result.reasons,['SCHEDULE_SLOTS_UNVERIFIED']);
    assert.equal(result.digest,null);
  }
});

test('blocks a target meeting already in the exclusion union and rejects altered inventory bytes', () => {
  const input=fixture();
  input.exclusions.inventory.pandaScoreMeetingIds.push('125');
  assert.throws(() => review(input),/exclusions_digest_mismatch/);
  input.exclusions.report.unionSha256=sha(JSON.stringify(input.exclusions.inventory));
  const result=review(input);
  assert.deepEqual(result.reasons,['TARGET_SERIES_ALREADY_EXPOSED']);
  assert.deepEqual(result.excludedSeries,['125']);
  assert.equal(result.digest,null);
});

test('refuses review at or after the first start, as well as future observations and mismatched policy', () => {
  const input=fixture();
  const first=input.report.schedule.firstScheduledAt;
  for (const at of [first,'2027-01-20T11:00:00.001Z']) {
    assert.deepEqual(review(input,at).reasons,['REGISTRATION_WINDOW_CLOSED']);
  }
  delete input.report.schedule.firstScheduledAt;
  assert.deepEqual(review(input).reasons,['SCHEDULE_FIRST_START_UNVERIFIED']);
  input.report.schedule.firstScheduledAt=first;
  input.report.checkedAt='2027-01-19T13:05:00.001Z';
  input.report.schedule.policySha256=sha('other policy');
  assert.deepEqual(review(input).reasons,['SCHEDULE_AFTER_REVIEW','SCHEDULE_POLICY_UNVERIFIED']);
});

test('requires separate PC reviews and a revision of the shared inventory', () => {
  const input=fixture();
  const record=input.exclusions.report;
  record.reviews.peer=record.reviews.local;
  record.sharedRegistry.revisions=[];
  assert.deepEqual(review(input).reasons,['TWO_PC_REVIEWS_REQUIRED','SHARED_REVISIONS_REQUIRED']);
});
