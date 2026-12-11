import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {jointRehearsalFixture,recordedAt} from '../fixtures/h2-joint-registration.mjs';
import {rehearseJointRegistration,replayJointRehearsal} from '../../tools/research/rehearse-h2-joint-registration.mjs';

const candidate = '9eb1e2c0c7736aab9afefdf15972d539f22173ba9569d01620712371a635167b';

test('both schedules survive serialization and replay under a single frozen model',() => {
  const input = jointRehearsalFixture();
  const receipt = rehearseJointRegistration(input,candidate,recordedAt);
  assert.equal(receipt.scopes.length,2);
  assert.deepEqual(receipt.counts,{series:25,minMaps:50,maxMaps:75,canMeetCountFloors:true});
  assert.equal(receipt.earliestSeriesAt,'2027-01-09T12:00:00.000Z');
  assert.equal(receipt.registrationPerformed,false);
  assert.equal(receipt.collectionAllowed,false);
  replayJointRehearsal(JSON.parse(JSON.stringify(receipt)),input,candidate);
  receipt.scopes[0].slots.pop();
  assert.throws(() => replayJointRehearsal(receipt,input,candidate),/rehearsal_changed/);
});

test('one millisecond before earliest start passes, equality and later fail for both editions',() => {
  const input = jointRehearsalFixture();
  input.watch.checkedAt = '2027-01-09T10:00:00.000Z';
  input.watch.reviews.reverse();
  input.organizers.reverse();
  rehearseJointRegistration(input,candidate,'2027-01-09T11:59:59.999Z');
  for (const at of ['2027-01-09T12:00:00.000Z','2027-01-09T12:00:00.001Z']) {
    assert.throws(() => rehearseJointRegistration(input,candidate,at),/registration_deadline_reached/);
  }
});

test('incomplete or conflicting schedules and future evidence fail before freezing',() => {
  for (const [change,error] of [
    [x => x.organizers.pop(),/both_organizers_required/],
    [x => x.organizers[1].tier = 2,/incomplete_official_scope/],
    [x => x.organizers[1].slots.pop(),/schedule_disagreement/],
    [x => x.organizers[0].slots[0].scheduledAt = recordedAt,/schedule_disagreement/],
    [x => x.organizers[0].observedAt = '2027-01-10T00:00:00.000Z',/future_organizer_evidence/],
    [x => x.syntheticOnly = false,/synthetic_schedule_required/],
  ]) {
    const input = jointRehearsalFixture();
    change(input);
    assert.throws(() => rehearseJointRegistration(input,candidate,recordedAt),error);
  }
});

test('changed model bytes fail during initial registration and replay',() => {
  const input = jointRehearsalFixture();
  const changed = createHash('sha256').update('substituted model bytes').digest('hex');
  const receipt = rehearseJointRegistration(input,candidate,recordedAt);
  assert.throws(() => rehearseJointRegistration(input,changed,recordedAt),/candidate_changed/);
  assert.throws(() => replayJointRehearsal(receipt,input,changed),/candidate_changed/);
});
