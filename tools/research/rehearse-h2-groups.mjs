// Closed synthetic counterfactual. No registry writes and no real schedule input.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {freezeAt,publication,roundFixture} from '../../tests/fixtures/h2-rounds.mjs';
import {syntheticBindings} from '../../tests/fixtures/h2-joint-exclusions.mjs';
import {registrationDigest} from './conditional-registration.mjs';
import {bindRound,freezeRounds,roundPublication,screenRoundMembership} from './rehearse-h2-rounds.mjs';
import {screenJointExclusions} from './screen-h2-joint-exclusions.mjs';

const clock=z.iso.datetime({precision:3}).refine(v=>new Date(v).toISOString()===v);

// Replace only the first synthetic Swiss round. All other rounds keep their strict bindings.
// Organizer positions prove the denominator. No position is assigned to a provider meeting.
export function groupFirstSwiss(frozen,input,recordedAt,expectedDigest=null) {
  const {fingerprint,...body}=frozen;
  assert(fingerprint===registrationDigest(body) && body.syntheticOnly===true &&
    body.format==='h2-round-structure-rehearsal-v1' && !body.publications.length,'initial_rehearsal_required');
  const {batch}=roundPublication(input);
  const {editionId,stageId,round,bestOf,observedAt,meetings,slots}=batch;
  const edition=body.plan.editions[0], target=edition.rounds[0];
  assert(target.kind==='swiss' && editionId===edition.editionId && round===target.round &&
    stageId===target.stageId && bestOf===target.bestOf,'wrong_round');
  clock.parse(recordedAt);
  assert(body.frozenAt<=observedAt && observedAt<=recordedAt && recordedAt<target.from,'outside_binding_window');
  assert(meetings.length===target.series && slots.length===target.series,'incomplete_round');
  const groups=new Map();
  for (const [i,slot] of slots.entries()) {
    assert(slot.position===i+1 && slot.meetingId===null,'unlinked_positions_required');
    const group=groups.get(slot.scheduledAt) ?? {scheduledAt:slot.scheduledAt,count:0,ids:[]};
    group.count++;
    groups.set(slot.scheduledAt,group);
  }
  assert(new Set(meetings.map(m=>m.matchId)).size===meetings.length,'duplicate_meeting');
  // roundPublication has sorted the IDs for a stable set encoding only.
  for (const m of meetings) {
    assert(m.editionId===editionId && m.stageId===stageId && m.bestOf===bestOf &&
      m.scheduledAt>=target.from && m.scheduledAt<target.until,'meeting_outside_round');
    const group=groups.get(m.scheduledAt);
    assert(group && group.ids.length<group.count,'time_counts_disagree');
    group.ids.push(m.matchId);
  }
  const schedule={syntheticOnly:true,planSha256:body.planSha256,editionId,stageId,round,bestOf,
    groups:[...groups.values()].sort((a,b)=>a.scheduledAt.localeCompare(b.scheduledAt))};
  const digest=registrationDigest(schedule);
  assert(expectedDigest===null || expectedDigest===digest,'group_revision_changed');
  return {schedule,digest};
}

function* permutations(ids) {
  if (!ids.length) yield [];
  for (const [i,id] of ids.entries()) {
    for (const rest of permutations(ids.filter((_,j)=>i!==j))) yield [id,...rest];
  }
}

function withoutLinks(batch) {
  return {...batch,slots:batch.slots.map(slot=>({...slot,meetingId:null}))};
}

function compareLayout(singleStart) {
  const plan=roundFixture(),latest=roundFixture().exclusions;
  plan.exclusions.pc1.pandaScoreMeetingIds.push('1010');
  const initial=freezeRounds(plan,freezeAt);
  const first=publication(0,1);
  if (singleStart) for (const row of [...first.slots,...first.meetings]) row.scheduledAt=first.slots[0].scheduledAt;
  const unlinked=withoutLinks(first);
  const {schedule,digest}=groupFirstSwiss(initial,unlinked,first.observedAt);
  assert.throws(()=>bindRound(initial,initial.fingerprint,unlinked,first.observedAt),/ambiguous_or_missing_meeting/);
  const rest=plan.editions.flatMap((e,i)=>e.rounds.map(r=>publication(i,r.round))).slice(1);
  const complete=batch=>{
    let head=bindRound(initial,initial.fingerprint,batch,batch.observedAt);
    for (const b of rest) head=bindRound(head,head.fingerprint,b,b.observedAt);
    return head;
  };
  const full=complete(first);
  const bindings=syntheticBindings(full.boundEditions);
  latest.pc2.openDotaSeriesIds.push(bindings[1].seriesId);
  latest.shared.mapIds.push(bindings[2].mapIds[1]);
  const inventories=[...Object.values(plan.exclusions),...Object.values(latest)];
  const scopesFor=grouped=>{
    const groupedSlots=grouped.groups.flatMap(g=>g.ids.map(matchId=>({matchId,bestOf:grouped.bestOf})));
    return full.boundEditions.map(({key,slots},i)=>({key,
      slots:i===0 ? [...groupedSlots,...slots.filter(s=>s.round!==1)] : slots}));
  };
  const scopes=scopesFor(schedule);
  // Rows include meeting ID, map count, status and individual exposure hits.
  const sorted=rows=>[...rows].sort((a,b)=>a.meetingId.localeCompare(b.meetingId));
  const compare=(members,selected=scopes)=>{
    const report=screenJointExclusions({syntheticOnly:true,scopes:selected},members,inventories);
    assert.equal(report.scheduledSeries,initial.counts.series);
    return {...report,rows:sorted(report.rows)};
  };
  const partial=bindings.filter(b=>b.meetingId!=='1013');
  const expected=compare(bindings),pending=compare(partial);
  let assignments=0;
  for (const ids of permutations(first.meetings.map(m=>m.matchId))) {
    const slots=first.slots.map((s,i)=>({...s,meetingId:ids[i]}));
    if (slots.some(s=>!first.meetings.some(m=>m.matchId===s.meetingId && m.scheduledAt===s.scheduledAt))) continue;
    const strict=complete({...first,slots});
    for (const [members,reference] of [[bindings,expected],[partial,pending]]) {
      const result=screenRoundMembership(strict,strict.fingerprint,members,latest);
      assert.deepEqual(sorted(result.rows),reference.rows);
      for (const key of Object.keys(reference)) if (key!=='rows') assert.equal(result[key],reference[key]);
    }
    assignments++;
  }
  assert.equal(assignments,singleStart ? 24 : 4);
  // A changed ID with unchanged counts passes a first observation but cannot replace a pinned set.
  const changed=structuredClone(unlinked);
  changed.meetings[0].matchId='9999';
  const replacement=groupFirstSwiss(initial,changed,changed.observedAt);
  assert.notEqual(replacement.digest,digest);
  assert.throws(()=>groupFirstSwiss(initial,changed,changed.observedAt,digest),/group_revision_changed/);
  const substituted=scopesFor(replacement.schedule);
  const altered=compare(syntheticBindings(substituted),substituted);
  assert.equal(altered.excludedSeries,expected.excludedSeries-1);
  assert.equal(altered.candidateSeries,expected.candidateSeries+1);
  assert.throws(()=>compare(bindings,substituted),/meeting_outside_frozen_edition/);
  return {sizes:schedule.groups.map(g=>g.count),digest,assignments,
    scheduledSeries:expected.scheduledSeries,excludedSeries:expected.excludedSeries,
    candidateSeries:expected.candidateSeries,candidateMaps:expected.candidateMaps,
    excludedMeetingIds:expected.rows.filter(r=>r.status==='excluded_whole_series').map(r=>r.meetingId),
    unverifiedFirstSetWithReplacement:{scheduledSeries:altered.scheduledSeries,
      excludedSeries:altered.excludedSeries,candidateSeries:altered.candidateSeries},
    pendingWithOneMissingBinding:pending.pendingSeries,selectionSha256:registrationDigest(expected.rows)};
}

export function rehearseGroups() {
  const layouts=[compareLayout(true),compareLayout(false)];
  assert.equal(layouts[0].selectionSha256,layouts[1].selectionSha256);
  return {format:'h2-synthetic-swiss-groups-v1',syntheticOnly:true,layouts,
    firstObservationProvesIdentity:false,registrationPerformed:false,collectionAllowed:false,
    scoringAllowed:false,activationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  assert.equal(process.argv.length,2,'synthetic_demo_only');
  console.log(JSON.stringify(rehearseGroups(),null,2));
}
