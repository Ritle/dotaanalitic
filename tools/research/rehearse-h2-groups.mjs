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

// Independent synthetic feeds use the same verified team-ID namespace.
// Neither a matching pair nor the order of the rows proves a provider meeting ID.
const externalId=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const snapshot={
  syntheticOnly:z.literal(true), editionId:externalId, stageId:externalId, round:z.literal(1),
  bestOf:z.literal([1,2,3,5]), observedAt:clock, publishedAt:clock.nullable(),
};
const pair={scheduledAt:clock,teamIds:z.array(externalId).max(2)};
const organizerPage=z.strictObject({...snapshot,source:z.literal('organizer'),
  fixtures:z.array(z.strictObject({...pair,position:z.int().positive(),meetingId:externalId.nullable()})).max(300)});
const providerPage=z.strictObject({...snapshot,source:z.literal('provider'),
  meetings:z.array(z.strictObject({...pair,matchId:externalId,status:z.literal('not_started')})).max(300)});

export function compareFirstSwissPairs(initial,organizerInput,providerInput,recordedAt) {
  const organizer=organizerPage.parse(organizerInput), provider=providerPage.parse(providerInput);
  const {editionId,stageId,round,bestOf}=organizer;
  assert(editionId===provider.editionId && stageId===provider.stageId && bestOf===provider.bestOf,
    'source_scope_mismatch');
  for (const page of [organizer,provider]) {
    assert(initial.frozenAt<=page.observedAt && page.observedAt<=recordedAt,'outside_binding_window');
    assert(page.publishedAt===null || page.publishedAt<=page.observedAt,'publication_after_observation');
  }
  const observedAt=organizer.observedAt>provider.observedAt ? organizer.observedAt : provider.observedAt;
  // Validate times, denominator and set of IDs independently of any claimed cross-references.
  const batch={syntheticOnly:true,editionId,stageId,round,bestOf,observedAt,
    slots:organizer.fixtures.map(({position,scheduledAt,meetingId})=>({position,scheduledAt,meetingId})),
    meetings:provider.meetings.map(({matchId,scheduledAt})=>({editionId,stageId,bestOf,matchId,scheduledAt}))};
  const grouped=groupFirstSwiss(initial,withoutLinks(batch),recordedAt);
  const links=organizer.fixtures.map(r=>r.meetingId).filter(v=>v!==null);
  assert(new Set(links).size===links.length,'duplicate_organizer_reference');
  for (const rows of [organizer.fixtures,provider.meetings]) {
    const teams=rows.flatMap(r=>r.teamIds);
    assert(new Set(teams).size===teams.length,'team_repeated_in_swiss_round');
  }
  const result={syntheticOnly:true,recordedAt,expectedPairs:organizer.fixtures.length,
    sources:[organizer,provider].map(page=>({source:page.source,observedAt:page.observedAt,
      publishedAt:page.publishedAt,sha256:registrationDigest(page)})),
    pairsMatch:null,meetingIdsConfirmed:false,confirmedLinks:0,bindingSha256:null,evidenceSha256:null,
    registrationPerformed:false,collectionAllowed:false,scoringAllowed:false,activationAllowed:false};
  const key=r=>JSON.stringify([r.scheduledAt,[...r.teamIds].sort()]);
  const complete=new Map(provider.meetings.filter(r=>r.teamIds.length===2).map(r=>[key(r),r.matchId]));
  const pairs=organizer.fixtures.map(key).sort();
  if ([...organizer.fixtures,...provider.meetings].every(r=>r.teamIds.length===2))
    result.pairsMatch=pairs.every(k=>complete.has(k));
  // Check known links even if an unrelated meeting is still missing an opponent.
  const byId=new Map(provider.meetings.map(m=>[m.matchId,m]));
  for (const fixture of organizer.fixtures) {
    if (fixture.meetingId===null) continue;
    const listed=byId.get(fixture.meetingId);
    if (!listed || listed.scheduledAt!==fixture.scheduledAt ||
        new Set([...listed.teamIds,...fixture.teamIds]).size>2)
      return {...result,status:'meeting_id_conflict'};
  }
  if (result.pairsMatch===null) return {...result,status:'participants_pending'};
  if (!result.pairsMatch) return {...result,status:'pairs_disagree'};
  const matched={...result,confirmedLinks:links.length,
    groupSha256:grouped.digest,pairingSha256:registrationDigest(pairs),
    observedMappingSha256:registrationDigest(pairs.map(k=>[k,complete.get(k)]))};
  if (links.length!==pairs.length) return {...matched,status:'pairs_only'};
  // Preserve the actual references, not ones inferred from pair equality.
  const strict=bindRound(initial,initial.fingerprint,batch,recordedAt);
  // Strict schedule receipts intentionally omit teams. Pin the two source snapshots separately.
  const evidenceSha256=registrationDigest({format:'h2-synthetic-pair-evidence-v1',
    sources:matched.sources,bindingSha256:strict.fingerprint,observedMappingSha256:matched.observedMappingSha256});
  return {...matched,status:'explicit_links_match',meetingIdsConfirmed:true,bindingSha256:strict.fingerprint,evidenceSha256};
}

export function syntheticPairPages() {
  const scope={syntheticOnly:true,editionId:'11',stageId:'101',round:1,bestOf:3,publishedAt:null};
  const scheduledAt='2027-01-09T12:00:00.000Z';
  // The organizer data are not derived from the provider response.
  const organizer={...scope,source:'organizer',observedAt:'2027-01-09T09:00:00.000Z',
    fixtures:[['1','2'],['3','4'],['5','6'],['7','8']].map((teamIds,i)=>({
      position:i+1,scheduledAt,teamIds,meetingId:null}))};
  const provider={...scope,source:'provider',observedAt:'2027-01-09T10:00:00.000Z',
    meetings:[['1012','6','5'],['1010','2','1'],['1013','8','7'],['1011','4','3']].map(([matchId,...teamIds])=>({
      scheduledAt,matchId,teamIds,status:'not_started'}))};
  return {organizer,provider,recordedAt:'2027-01-09T10:01:00.000Z'};
}

export function rehearsePairs() {
  const initial=freezeRounds(roundFixture(),freezeAt);
  const {organizer,provider,recordedAt}=syntheticPairPages();
  const review=(o,p)=>compareFirstSwissPairs(initial,o,p,recordedAt);
  const direct=structuredClone(organizer);
  direct.fixtures.forEach((f,i)=>f.meetingId=['1010','1011','1012','1013'][i]);
  const replacement=structuredClone(provider);
  replacement.meetings[1].matchId='9999';
  const swap=structuredClone(provider);
  [swap.meetings[0].matchId,swap.meetings[1].matchId]=[swap.meetings[1].matchId,swap.meetings[0].matchId];
  const changed=structuredClone(provider);
  [changed.meetings[0].teamIds[0],changed.meetings[1].teamIds[0]]=['2','6'];
  const pending=structuredClone(provider);
  pending.meetings[0].teamIds.pop();
  return {format:'h2-synthetic-first-swiss-pairs-v1',syntheticOnly:true,
    original:review(organizer,provider),changedOpponents:review(organizer,changed),
    missingOpponent:review(organizer,pending),replacedId:review(organizer,replacement),
    swappedIds:review(organizer,swap),withReferences:review(direct,provider),
    replacedWithReferences:review(direct,replacement),swappedWithReferences:review(direct,swap)};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [mode,...extra]=process.argv.slice(2);
  assert(!extra.length && (mode===undefined || mode==='--pairs'),'synthetic_demo_only');
  console.log(JSON.stringify(mode==='--pairs' ? rehearsePairs() : rehearseGroups(),null,2));
}
