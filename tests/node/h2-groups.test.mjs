import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {freezeAt,publication,roundFixture} from '../fixtures/h2-rounds.mjs';
import {freezeRounds,bindRound} from '../../tools/research/rehearse-h2-rounds.mjs';
import {groupFirstSwiss,rehearseGroups} from '../../tools/research/rehearse-h2-groups.mjs';

const initial=freezeRounds(roundFixture(),freezeAt);
function unlinked() {
  const b=publication(0,1);
  for (const slot of b.slots) slot.meetingId=null;
  return b;
}
const group=(b,expected=null)=>groupFirstSwiss(initial,b,b.observedAt,expected);

test('all 28 admissible positional assignments reproduce membership, hits and pending rows',()=>{
  const report=rehearseGroups();
  assert.deepEqual(report,JSON.parse(readFileSync(new URL('../../docs/evidence/h2-groups-20261219.json',import.meta.url))));
  assert.deepEqual(report.layouts.map(r=>r.assignments),[24,4]);
  for (const layout of report.layouts) {
    assert.equal(layout.scheduledSeries,30);
    assert.deepEqual(layout.excludedMeetingIds,['1010','1011','1012']);
    assert.equal(layout.candidateSeries,27);
    assert.equal(layout.candidateMaps,81);
    assert.equal(layout.pendingWithOneMissingBinding,1);
    assert.deepEqual(layout.unverifiedFirstSetWithReplacement,{scheduledSeries:30,excludedSeries:2,candidateSeries:28});
  }
  assert.equal(report.firstObservationProvesIdentity,false);
  for (const k of ['registrationPerformed','collectionAllowed','scoringAllowed','activationAllowed']) assert.equal(report[k],false);
});

test('set identity ignores array order, independent slot numbering and observation time within the deadline',()=>{
  const b=unlinked(),first=group(b);
  b.slots.reverse();
  b.slots.forEach((s,i)=>s.position=i+1);
  b.meetings.reverse();
  b.observedAt='2027-01-09T11:59:59.999Z';
  assert.deepEqual(group(b,first.digest),first);
  assert.deepEqual(first.schedule.groups.map(g=>g.ids),[['1010','1011'],['1012','1013']]);
  assert(!JSON.stringify(first.schedule).includes('position'));
  assert.throws(()=>bindRound(initial,initial.fingerprint,b,b.observedAt),/ambiguous_or_missing_meeting/);
});

test('missing, extra, repeated or moved rows cannot shrink or rebalance the scheduled denominator',()=>{
  for (const change of [
    b=>b.meetings.pop(), b=>b.slots.pop(), b=>{b.meetings.pop();b.slots.pop();},
    b=>b.meetings.push({...b.meetings[0],matchId:'9999'}),
    b=>b.meetings[0].matchId=b.meetings[1].matchId,
    b=>b.slots[0].position=2, b=>b.meetings[0].scheduledAt=b.meetings[2].scheduledAt,
    b=>b.slots[0].scheduledAt=b.slots[2].scheduledAt,
  ]) {
    const b=unlinked();
    change(b);
    assert.throws(()=>group(b),/incomplete_round|duplicate_meeting|positions_required|time_counts_disagree/);
  }
});

test('replacement, a swap across starts and a joint reschedule change the pinned identity',()=>{
  const {digest}=group(unlinked());
  for (const change of [
    b=>b.meetings[0].matchId='9999',
    b=>{[b.meetings[0].matchId,b.meetings[2].matchId]=[b.meetings[2].matchId,b.meetings[0].matchId];},
    b=>b.slots[0].scheduledAt=b.meetings[0].scheduledAt='2027-01-09T13:00:00.000Z',
  ]) {
    const b=unlinked();
    change(b);
    assert.notEqual(group(b).digest,digest);
    assert.throws(()=>group(b,digest),/group_revision_changed/);
  }
});

test('do not discard existing links, accept post-start fields or group outside this synthetic Swiss scope',()=>{
  for (const change of [
    b=>b.syntheticOnly=false, b=>b.round=2, b=>b.stageId='102', b=>b.editionId='12',
    b=>b.bestOf=5, b=>b.meetings[0].bestOf=5, b=>b.meetings[0].stageId='102',
    b=>b.meetings[0].editionId='12', b=>b.slots[0].meetingId=b.meetings[0].matchId,
    b=>b.meetings[0].winnerId='10', b=>b.slots[0].advancesTo='final',
    b=>b.slots[0].scheduledAt=b.meetings[0].scheduledAt='2027-01-09T22:00:00.000Z',
  ]) {
    const b=unlinked();
    change(b);
    assert.throws(()=>group(b));
  }
  const plan=roundFixture();
  for (const r of plan.editions[0].rounds.slice(0,3)) r.kind='playoffs';
  const b=unlinked();
  assert.throws(()=>groupFirstSwiss(freezeRounds(plan,freezeAt),b,b.observedAt),/wrong_round/);
});

test('preserve the frozen scope and enforce both clocks strictly before round opening',()=>{
  const b=unlinked();
  assert.throws(()=>groupFirstSwiss(initial,b,'2027-01-09T12:00:00.000Z'),/outside_binding_window/);
  assert.throws(()=>groupFirstSwiss(initial,b,freezeAt),/outside_binding_window/);
  assert.throws(()=>group({...b,observedAt:'2027-01-07T10:00:00.000Z'}),/outside_binding_window/);
  const tampered=structuredClone(initial);
  tampered.plan.exclusions.shared.mapIds.push('9');
  assert.throws(()=>groupFirstSwiss(tampered,b,b.observedAt),/initial_rehearsal_required/);
});
