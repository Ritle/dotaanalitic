import assert from 'node:assert/strict';
import test from 'node:test';
import {freezeAt,publication,roundFixture} from '../fixtures/h2-rounds.mjs';
import {syntheticBindings} from '../fixtures/h2-joint-exclusions.mjs';
import {freezeRounds,bindRound,screenRoundMembership} from '../../tools/research/rehearse-h2-rounds.mjs';

const start = () => freezeRounds(roundFixture(),freezeAt);
const bind = (receipt,batch=publication(0,1),at=batch.observedAt) =>
  bindRound(receipt,receipt.fingerprint,batch,at);

test('both editions and BO5 finals freeze before any meeting IDs, followed by round-by-round publication',()=>{
  const plan=roundFixture();
  plan.exclusions.pc2.pandaScoreMeetingIds=['1010'];
  const first=freezeRounds(plan,freezeAt);
  assert.deepEqual(first.counts,{series:30,minMaps:62,maxMaps:94});
  assert.equal(first.pendingSeries,30);
  assert.equal(first.status,'awaiting_rounds');
  assert(first.boundEditions.every(s=>s.slots.length===0));
  const run=()=>{
    let head=first;
    for (const i of [0,1]) for (let n=1;n<=5;n++) {
      const previous=JSON.parse(JSON.stringify(head));
      head=bind(previous,publication(i,n));
      assert.equal(head.previousSha256,previous.fingerprint);
      assert.equal(head.planSha256,first.planSha256);
      assert.deepEqual(head.counts,first.counts);
      assert.equal(head.registrationPerformed,false);
      assert.equal(head.collectionAllowed,false);
      assert.equal(head.scoringAllowed,false);
      assert.equal(head.activationAllowed,false);
    }
    return head;
  };
  const last=run();
  assert.deepEqual(last,run());
  assert.equal(first.pendingSeries,30);
  assert.equal(last.status,'schedule_bound');
  assert.equal(last.pendingSeries,0);
  assert.equal(last.boundEditions[0].slots[0].excluded,true);
  assert.deepEqual(last.boundEditions.map(s=>s.slots.at(-1).bestOf),[5,5]);
  // Use the existing whole-series exclusion screen after the late bindings.
  const bindings=syntheticBindings(last.boundEditions);
  bindings.at(-1).mapIds.push('9100000000001','9100000000002');
  const latest=roundFixture().exclusions;
  latest.shared.mapIds.push('9100000000002');
  const screened=screenRoundMembership(last,last.fingerprint,bindings,latest);
  assert.equal(screened.scheduledSeries,30);
  assert.equal(screened.excludedSeries,2);
  assert.equal(screened.observedMaps,92);
  assert.equal(screened.rows.at(-1).status,'excluded_whole_series');
  assert.equal(screened.candidateSeries,28);
  assert.equal(screened.scoringAllowed,false);
  // The missing first meeting is already excluded by ID. The last two need map bindings,
  // including the final whose map-only exposure cannot yet be attributed to its meeting.
  const partial=screenRoundMembership(last,last.fingerprint,bindings.slice(1,-2),latest);
  assert.equal(partial.scheduledSeries,30);
  assert.equal(partial.excludedSeries,1);
  assert.equal(partial.pendingSeries,2);
  assert.equal(partial.candidateSeries,27);
  assert.throws(()=>screenRoundMembership(last,first.fingerprint,bindings,latest),/fingerprint/);
  assert.throws(()=>screenRoundMembership(last,last.fingerprint,[{...bindings[0],winnerId:'1'}],latest));
  delete latest.pc1;
  assert.throws(()=>screenRoundMembership(last,last.fingerprint,bindings,latest));
});

test('binding a single round never creates a smaller, apparently complete cohort',()=>{
  const head=bind(start());
  assert.equal(head.pendingSeries,26);
  assert.throws(()=>screenRoundMembership(head,head.fingerprint,syntheticBindings(head.boundEditions),
    roundFixture().exclusions),/rounds_incomplete/);
});

test('missing, overlapping, late and over-budget structures cannot be frozen',()=>{
  for (const change of [
    p=>p.syntheticOnly=false, p=>p.editions.pop(), p=>p.editions.reverse(),
    p=>p.editions[0].complete=false, p=>p.editions[0].tier1Reviewed=false,
    p=>p.editions[0].observedAt='2027-01-08T10:00:00.001Z',
    p=>p.editions[0].rounds.pop(), p=>p.editions[0].rounds.splice(1,1),
    p=>p.editions[0].rounds.at(-1).bestOf=3, p=>p.editions[0].rounds.at(-1).series=2,
    p=>p.editions[0].rounds[1].from=p.editions[0].rounds[0].from,
    p=>p.editions[1].rounds.at(-1).until='2027-02-02T00:00:00.001Z',
    p=>p.editions[0].rounds[0].matchId='999', p=>delete p.exclusions.pc2,
    p=>p.editions.forEach(e=>e.rounds.forEach(r=>r.series=1)),
  ]) {
    const plan=roundFixture();
    change(plan);
    assert.throws(()=>freezeRounds(plan,freezeAt));
  }
  for(const [count,error] of [[75,/map_budget_at_risk/],[140,/map_budget_exceeded/]]) {
    const plan=roundFixture();
    plan.editions[0].rounds[0].series=count;
    assert.throws(()=>freezeRounds(plan,freezeAt),error);
  }
  assert.throws(()=>freezeRounds(roundFixture(),roundFixture().editions[0].rounds[0].from),/deadline/);
});

test('simultaneous meetings require an unambiguous binding, independent of array order',()=>{
  const head=start(), batch=publication(0,1), expected=bind(head,batch);
  batch.meetings.reverse();
  batch.slots.reverse();
  assert.deepEqual(bind(head,batch),expected);
  assert.deepEqual(bind(expected,batch),expected);
  batch.slots[0].meetingId=null;
  assert.deepEqual(bind(head,batch).boundEditions,expected.boundEditions);
  batch.slots[1].meetingId=null;
  assert.throws(()=>bind(head,batch),/ambiguous/);
});

test('a later round may be announced after opening day but before its own deadline',()=>{
  const first=bind(start()), batch=publication(0,2);
  const second=bind(first,batch,'2027-01-10T11:59:59.999Z');
  assert.equal(second.pendingSeries,22);
  assert.equal(second.boundEditions[0].slots.length,8);
  assert.equal(first.boundEditions[0].slots.length,4);
  assert.throws(()=>bind(first,batch,'2027-01-10T12:00:00.000Z'),/deadline/);
});

test('one capture can publish multiple rounds and later identical polls keep the original receipt',()=>{
  const firstBatch=publication(0,1);
  const first=bind(start(),firstBatch,'2027-01-09T10:01:00.000Z');
  const secondBatch={...publication(0,2),observedAt:firstBatch.observedAt};
  const second=bind(first,secondBatch,'2027-01-09T10:02:00.000Z');
  assert.equal(second.pendingSeries,22);
  assert.equal(second.publications[1].observedAt,firstBatch.observedAt);
  const repeat={...firstBatch,observedAt:'2027-01-09T10:03:00.000Z'};
  assert.deepEqual(bind(second,repeat),second);
  assert.throws(()=>bind(second,repeat,first.recordedAt),/clock/);
  assert.throws(()=>bind(first,secondBatch,firstBatch.observedAt),/clock/);
});

test('conflicts, incomplete pages, changes of scope and result-bearing metadata fail closed',()=>{
  const head=start();
  for (const change of [
    b=>b.syntheticOnly=false, b=>b.stageId='500', b=>b.editionId='12', b=>b.round=2,
    b=>b.bestOf=5, b=>b.meetings[0].bestOf=5, b=>b.meetings[0].editionId='12',
    b=>b.meetings[0].stageId='500', b=>b.meetings.pop(), b=>b.slots.pop(),
    b=>b.meetings.push({...b.meetings[0],matchId:'8000'}),
    b=>b.meetings[0].matchId=b.meetings[1].matchId, b=>b.meetings[0].matchId='01',
    b=>b.slots[0].position=2, b=>b.slots[0].meetingId=b.slots[1].meetingId,
    b=>b.slots[0].scheduledAt=b.slots[2].scheduledAt,
    b=>b.slots[0].scheduledAt=b.meetings[0].scheduledAt='2027-01-09T22:00:00.000Z',
    b=>b.meetings[0].winnerId='42', b=>b.meetings[0].teamIds=['1','2'],
    b=>b.slots[0].score=[2,0], b=>b.duration=3600,
  ]) {
    const batch=publication(0,1);
    change(batch);
    assert.throws(()=>bind(head,batch));
  }
  assert.deepEqual(head,start());
});

test('an earlier receipt, source or slot cannot be silently replaced or backdated',()=>{
  const head=start(), batch=publication(0,1);
  assert.throws(()=>bindRound(head,'0'.repeat(64),batch,batch.observedAt),/fingerprint/);
  const tampered=structuredClone(head);
  tampered.plan.editions[0].rounds[0].series--;
  assert.throws(()=>bind(tampered),/fingerprint/);
  assert.throws(()=>bind(head,batch,freezeAt),/clock/);
  assert.throws(()=>bind(head,batch,batch.meetings[0].scheduledAt),/deadline/);
  assert.throws(()=>bind(head,publication(0,2)),/deadline/);
  const first=bind(head);
  const changed=publication(0,1);
  changed.slots[0].meetingId=changed.meetings[0].matchId='9001';
  assert.throws(()=>bind(first,changed),/already_bound/);
  const next=publication(0,2);
  next.slots[0].meetingId=next.meetings[0].matchId=batch.meetings[0].matchId;
  assert.throws(()=>bind(first,next),/duplicate/);
});
