import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readOrganizerDocuments} from '../../tools/research/compare-h2-organizer-schedules.mjs';
import {organizerScheduleFixture} from '../fixtures/h2-organizer-schedules.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildReadinessSnapshot} from '../../tools/research/summarize-h2-joint-readiness.mjs';
import {jointRehearsalFixture,recordedAt} from '../fixtures/h2-joint-registration.mjs';
import {rehearseJointRegistration,replayJointRehearsal,rehearseReviewedSchedules} from '../../tools/research/rehearse-h2-joint-registration.mjs';

const candidate = '9eb1e2c0c7736aab9afefdf15972d539f22173ba9569d01620712371a635167b';

function reviewedFixture({tier1Reviewed=true,excludedIds=[],formats}={}) {
  const {watch,documents}=organizerScheduleFixture(formats);
  documents['dreamleague-31'].review.tier1Reviewed=tier1Reviewed;
  for (const doc of Object.values(documents)) doc.reviewFileSha256=sha(JSON.stringify(doc.review));
  const fixture={documents,watchBytes:Buffer.from(JSON.stringify(watch)),
    exclusions:{inventories:[{pandaScoreMeetingIds:[...excludedIds]}],registrySha256:sha('fixture registry'),r4Sha256:sha('fixture r4')}};
  const snapshot=()=>buildReadinessSnapshot(fixture.watchBytes,documents,fixture.exclusions,Date.parse(recordedAt));
  const bytes=Buffer.from(JSON.stringify(snapshot().summary));
  return {fixture,run:(at=recordedAt,expected=sha(bytes))=>rehearseReviewedSchedules(bytes,expected,snapshot(),candidate,at)};
}

test('reviewed schedules bind the saved summary and keep both editions in a rehearsal only',()=>{
  const {run}=reviewedFixture();
  const receipt=run();
  assert.deepEqual(run(),receipt);
  assert.deepEqual(receipt.scopes.map(s=>s.slots.length),[13,12]);
  assert.deepEqual(receipt.remaining,{series:25,minMaps:50,maxMaps:75});
  assert.equal(receipt.registrationPerformed,false);
  assert.equal(receipt.collectionAllowed,false);
  assert.throws(()=>run(recordedAt,sha('replaced summary')),/readiness_digest_mismatch/);
  assert.throws(()=>run('2027-01-08T22:00:00.000Z'),/watch_not_current/);
  assert.throws(()=>run(receipt.earliestSeriesAt),/registration_deadline_reached/);
});

test('equivalent provider JSON, changed organizer files and altered exclusions invalidate the saved summary',()=>{
  const {fixture,run}=reviewedFixture();
  const original=fixture.watchBytes;
  fixture.watchBytes=Buffer.concat([original,Buffer.from('\n')]);
  assert.throws(()=>run(),/readiness_inputs_changed/);
  fixture.watchBytes=original;
  for (const doc of Object.values(fixture.documents)) {
    const digest=doc.reviewFileSha256;
    doc.reviewFileSha256=sha(JSON.stringify(doc.review)+'\n');
    assert.throws(()=>run(),/readiness_inputs_changed/);
    doc.reviewFileSha256=digest;
    const source=doc.bytes;
    doc.bytes=Buffer.from('different organizer page');
    assert.throws(()=>run(),/organizer_source_changed/);
    doc.bytes=source;
  }
  fixture.exclusions.inventories[0].pandaScoreMeetingIds.push('1000');
  assert.throws(()=>run(),/readiness_inputs_changed/);
});

test('a faithful replay still requires reviewed tier and sufficient remaining capacity',()=>{
  assert.throws(()=>reviewedFixture({tier1Reviewed:false}).run(),/tier1_review_required/);
  assert.throws(()=>reviewedFixture({excludedIds:['1000']}).run(),/insufficient_reviewed_schedule/);
});

test('neither rehearsal can accept a possible or certain target map budget overrun',()=>{
  for (const count of [101,151]) {
    const formats=Array(count).fill(3);
    const error=count===101 ? /map_budget_at_risk/ : /map_budget_exceeded/;
    assert.throws(()=>rehearseJointRegistration(jointRehearsalFixture(formats),candidate,recordedAt),error);
    assert.throws(()=>reviewedFixture({formats,excludedIds:['1000']}).run(),error);
  }
});

test('a maximum of exactly 300 maps fits both rehearsals',()=>{
  const formats=Array(100).fill(3);
  assert.equal(rehearseJointRegistration(jointRehearsalFixture(formats),candidate,recordedAt).counts.maxMaps,300);
  assert.equal(reviewedFixture({formats}).run().remaining.maxMaps,300);
});

test('the organizer reader binds the exact review file bytes used to issue the summary',async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),'h2-reviewed-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {watch,documents}=organizerScheduleFixture();
  for (const [key,doc] of Object.entries(documents)) {
    await writeFile(join(dir,key+'.review.json'),JSON.stringify(doc.review));
    await writeFile(join(dir,key+'.source'),doc.bytes);
  }
  const readSnapshot=async()=>buildReadinessSnapshot(Buffer.from(JSON.stringify(watch)),await readOrganizerDocuments(dir),
    {inventories:[{pandaScoreMeetingIds:[]}]},Date.parse(recordedAt));
  const before=await readSnapshot(),bytes=Buffer.from(JSON.stringify(before.summary));
  rehearseReviewedSchedules(bytes,sha(bytes),before,candidate,recordedAt);
  const key='dreamleague-31';
  await writeFile(join(dir,key+'.review.json'),JSON.stringify(documents[key].review)+'\n');
  const after=await readSnapshot();
  assert.throws(()=>rehearseReviewedSchedules(bytes,sha(bytes),after,candidate,recordedAt),/readiness_inputs_changed/);
});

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
