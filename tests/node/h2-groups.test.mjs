import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {freezeAt,publication,roundFixture} from '../fixtures/h2-rounds.mjs';
import {freezeRounds,bindRound} from '../../tools/research/rehearse-h2-rounds.mjs';
import {groupFirstSwiss,rehearseGroups,compareFirstSwissPairs,syntheticPairPages,rehearsePairs}
  from '../../tools/research/rehearse-h2-groups.mjs';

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

const checkPairs=({organizer,provider,recordedAt})=>compareFirstSwissPairs(initial,organizer,provider,recordedAt);

test('team order and page order do not change the observed pairing or its ID mapping',()=>{
  const input=syntheticPairPages(),base=checkPairs(input);
  assert.equal(base.status,'pairs_only');
  assert.equal(base.meetingIdsConfirmed,false);
  assert.equal(base.bindingSha256,null);
  assert.deepEqual(base.sources.map(r=>r.publishedAt),[null,null]);
  for (const rows of [input.organizer.fixtures,input.provider.meetings]) {
    rows.reverse();
    for (const r of rows) r.teamIds.reverse();
  }
  const reordered=checkPairs(input);
  for (const k of ['groupSha256','pairingSha256','observedMappingSha256']) assert.equal(reordered[k],base[k]);
  assert.notDeepEqual(reordered.sources,base.sources);
});

test('only the original pairing among all 105 partitions of eight teams agrees',()=>{
  function* pairings(teams) {
    if (!teams.length) yield [];
    for (let i=1;i<teams.length;i++) {
      const remaining=teams.filter((_,j)=>j!==0 && j!==i);
      for (const rest of pairings(remaining)) yield [[teams[0],teams[i]],...rest];
    }
  }
  const input=syntheticPairPages(),counts={pairs_only:0,pairs_disagree:0};
  for (const pairs of pairings(['1','2','3','4','5','6','7','8'])) {
    input.provider.meetings.forEach((m,i)=>m.teamIds=pairs[i]);
    const result=checkPairs(input);
    counts[result.status]++;
    assert.equal(result.meetingIdsConfirmed,false);
    assert.equal(result.bindingSha256,null);
  }
  assert.deepEqual(counts,{pairs_only:1,pairs_disagree:104});
});

test('all 24 ID permutations keep the pairs but only one satisfies independent references',()=>{
  const input=syntheticPairPages(), ids=['1010','1011','1012','1013'];
  const original=checkPairs(input),mappings=new Set();
  const linked=structuredClone(input.organizer);
  linked.fixtures.forEach((f,i)=>f.meetingId=ids[i]);
  let verified=0;
  for (const a of ids) for (const b of ids) for (const c of ids) {
    if (new Set([a,b,c]).size!==3) continue;
    const assignment=[a,b,c,ids.find(id=>![a,b,c].includes(id))];
    input.provider.meetings.forEach((m,i)=>m.matchId=assignment[i]);
    const observation=checkPairs(input);
    assert.equal(observation.groupSha256,original.groupSha256);
    assert.equal(observation.pairingSha256,original.pairingSha256);
    assert.equal(observation.status,'pairs_only');
    mappings.add(observation.observedMappingSha256);
    const result=checkPairs({...input,organizer:linked});
    assert.equal(result.pairsMatch,true);
    if (result.meetingIdsConfirmed) {
      verified++;
      assert.equal(observation.observedMappingSha256,original.observedMappingSha256);
      assert.match(result.bindingSha256,/^[a-f0-9]{64}$/);
    } else {
      assert.equal(result.status,'meeting_id_conflict');
      assert.equal(result.bindingSha256,null);
    }
  }
  assert.equal(mappings.size,24);
  assert.equal(verified,1);
});

test('an entirely new ID passes pair comparison only, explicit references detect the substitution',()=>{
  const demo=rehearsePairs();
  assert.equal(demo.original.pairingSha256,demo.replacedId.pairingSha256);
  assert.notEqual(demo.original.groupSha256,demo.replacedId.groupSha256);
  assert.equal(demo.replacedId.status,'pairs_only');
  assert.equal(demo.replacedWithReferences.status,'meeting_id_conflict');
  assert.equal(demo.changedOpponents.status,'pairs_disagree');
  assert.equal(demo.withReferences.confirmedLinks,4);
  for (const result of Object.values(demo).filter(r=>r.status)) {
    for (const flag of ['registrationPerformed','collectionAllowed','scoringAllowed','activationAllowed'])
      assert.equal(result[flag],false);
  }
});

test('three direct links do not turn an inferred fourth into independent confirmation',()=>{
  const input=syntheticPairPages();
  input.organizer.fixtures.slice(0,3).forEach((f,i)=>f.meetingId=String(1010+i));
  const result=checkPairs(input);
  assert.equal(result.confirmedLinks,3);
  assert.equal(result.pairsMatch,true);
  assert.equal(result.meetingIdsConfirmed,false);
  assert.equal(result.evidenceSha256,null);
  input.provider.meetings.find(m=>m.matchId==='1013').matchId='9999';
  const changed=checkPairs(input);
  assert.equal(changed.status,'pairs_only');
  assert.notEqual(changed.observedMappingSha256,result.observedMappingSha256);
  input.organizer.fixtures[3].meetingId='1013';
  assert.equal(checkPairs(input).status,'meeting_id_conflict');
});

test('corrected participants in both sources change the evidence even for identical schedule IDs',()=>{
  const input=syntheticPairPages();
  input.organizer.fixtures.forEach((f,i)=>f.meetingId=String(1010+i));
  const first=checkPairs(input);
  assert.match(first.evidenceSha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(checkPairs(structuredClone(input)),first);
  input.organizer.fixtures[0].teamIds=['9','2'];
  input.provider.meetings[1].teamIds=['2','9'];
  const revised=checkPairs(input);
  assert.equal(revised.bindingSha256,first.bindingSha256);
  assert.notEqual(revised.observedMappingSha256,first.observedMappingSha256);
  assert.notEqual(revised.evidenceSha256,first.evidenceSha256);
});

test('incomplete participants and partial or conflicting links never yield an initial binding',()=>{
  const input=syntheticPairPages();
  input.organizer.fixtures[0].meetingId='1010';
  const partial=checkPairs(input);
  assert.equal(partial.confirmedLinks,1);
  assert.equal(partial.meetingIdsConfirmed,false);
  assert.equal(partial.bindingSha256,null);
  for (const row of [input.organizer.fixtures[2],input.provider.meetings[0]]) {
    const saved=row.teamIds;
    for (const unknown of [[],[saved[0]]]) {
      row.teamIds=unknown;
      const result=checkPairs(input);
      assert.equal(result.status,'participants_pending');
      assert.equal(result.pairsMatch,null);
      assert.equal(result.bindingSha256,null);
    }
    row.teamIds=saved;
  }
  input.provider.meetings[0].teamIds=[];
  input.organizer.fixtures[0].meetingId='9999';
  assert.equal(checkPairs(input).status,'meeting_id_conflict');
});

test('malformed, incomplete and duplicated Swiss observations cannot establish a full round',()=>{
  for (const change of [
    o=>o.fixtures.pop(), (_,p)=>p.meetings.pop(), o=>o.fixtures[1].position=1,
    o=>o.fixtures[0].teamIds=['1','1'], (_,p)=>p.meetings[1].teamIds=p.meetings[0].teamIds,
    o=>o.fixtures[0].meetingId=o.fixtures[1].meetingId='1010',
    (_,p)=>p.meetings[0].matchId=p.meetings[1].matchId,
    o=>o.fixtures[0].teamIds=['0','2'], o=>o.fixtures[0].teamIds=[1,'2'],
    o=>o.syntheticOnly=false, (_,p)=>p.source='organizer', o=>o.stageId='202',
    (_,p)=>p.round=2, (_,p)=>p.meetings[0].status='running',
    (_,p)=>p.meetings[0].winnerId='4', o=>o.fixtures[0].duration=1,
  ]) {
    const input=syntheticPairPages();
    change(input.organizer,input.provider);
    assert.throws(()=>checkPairs(input));
  }
});

test('a provider reschedule or an exchange between starts is detected even if all teams remain',()=>{
  const input=syntheticPairPages();
  const later='2027-01-09T15:00:00.000Z';
  input.provider.meetings[0].scheduledAt=later;
  assert.throws(()=>checkPairs(input),/time_counts_disagree/);
  input.organizer.fixtures[0].scheduledAt=later;
  assert.equal(checkPairs(input).status,'pairs_disagree');
  input.organizer.fixtures[0].scheduledAt=input.organizer.fixtures[2].scheduledAt;
  input.organizer.fixtures[2].scheduledAt=later;
  assert.equal(checkPairs(input).status,'pairs_only');
});

test('both captures and local recording must precede the deadline, publication is not backdated',()=>{
  const edge='2027-01-09T12:00:00.000Z',before='2027-01-09T11:59:59.999Z';
  for (const source of ['organizer','provider']) {
    const input=syntheticPairPages();
    input[source].observedAt=input.recordedAt=before;
    assert.equal(checkPairs(input).status,'pairs_only');
    input[source].publishedAt=edge;
    assert.throws(()=>checkPairs(input),/publication_after_observation/);
    input[source].publishedAt=null;
    input[source].observedAt=edge;
    assert.throws(()=>checkPairs(input),/outside_binding_window/);
    input.recordedAt=edge;
    assert.throws(()=>checkPairs(input),/outside_binding_window/);
    input[source].observedAt='2027-01-07T10:00:00.000Z';
    assert.throws(()=>checkPairs(input),/outside_binding_window/);
  }
});
