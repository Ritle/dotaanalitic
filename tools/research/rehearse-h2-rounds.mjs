/** Offline rehearsal only. No registry writes, result fields or permission to score. */
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {registrationDigest} from './conditional-registration.mjs';
import {jointStructureLimits} from './check-h2-joint-window.mjs';
import {screenJointExclusions} from './screen-h2-joint-exclusions.mjs';

const id=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const clock=z.iso.datetime({precision:3}).refine(v=>new Date(v).toISOString()===v);
const index=z.int().min(1).max(300);
const bestOf=z.literal([1,2,3,5]);
const inventory=z.strictObject({mapIds:z.array(id),openDotaSeriesIds:z.array(id),pandaScoreMeetingIds:z.array(id)});
const inventories=z.strictObject({pc1:inventory,pc2:inventory,shared:inventory});
const membership=z.strictObject({
  key:z.string(),meetingId:id,seriesId:id.nullable(),mapIds:z.array(id).max(5),complete:z.boolean(),
});
const roundSchema=z.strictObject({
  round:index,kind:z.enum(['swiss','playoffs','final']),stageId:id,series:index,bestOf,from:clock,until:clock,
});
const structure=z.strictObject({
  syntheticOnly:z.literal(true),
  exclusions:inventories,
  editions:z.array(z.strictObject({
    key:z.string(),editionId:id,tier1Reviewed:z.literal(true),complete:z.literal(true),
    observedAt:clock,structureSha256:z.string().regex(/^[a-f0-9]{64}$/),rounds:z.array(roundSchema).min(2).max(300),
  })).length(2),
});
const publication=z.strictObject({
  syntheticOnly:z.literal(true),editionId:id,stageId:id,round:index,bestOf,observedAt:clock,
  slots:z.array(z.strictObject({position:index,scheduledAt:clock,meetingId:id.nullable()})).max(300),
  meetings:z.array(z.strictObject({editionId:id,stageId:id,matchId:id,bestOf,scheduledAt:clock})).max(300),
});

function seal(body) {
  return {...body,fingerprint:registrationDigest(body)};
}

export function freezeRounds(input,recordedAt) {
  clock.parse(recordedAt);
  const plan=structure.parse(input);
  const slots=plan.editions.flatMap(e=>e.rounds.flatMap(r=>Array(r.series).fill(r)));
  const limits=jointStructureLimits(slots);
  const {counts,floors,mapBudget}=limits;
  assert.equal(mapBudget.status,'within_limit','map_budget_'+mapBudget.status);
  assert(counts.series>=floors.series && counts.maxMaps>=floors.pairedMaps,'insufficient_planned_capacity');
  assert.equal(new Set(plan.editions.map(e=>e.editionId)).size,plan.editions.length,'duplicate_edition');
  const stages=new Map();
  for (const [i,edition] of plan.editions.entries()) {
    const bounds=limits.editions[i];
    assert.equal(edition.key,bounds.key,'unexpected_edition');
    assert(edition.observedAt<=recordedAt,'future_structure');
    assert(recordedAt<edition.rounds[0].from,'structure_deadline');
    let after=bounds.from;
    let playoffs=false;
    for (const [j,r] of edition.rounds.entries()) {
      assert(r.round===j+1 && r.from>=after && r.from<r.until && r.until<=bounds.until,'invalid_round_window');
      after=r.until;
      const isFinal=j===edition.rounds.length-1;
      assert((r.kind==='final')===isFinal && (!isFinal || (r.series===1 && r.bestOf===5)),'invalid_bo5_final');
      assert(!playoffs || r.kind!=='swiss','swiss_after_playoffs');
      playoffs=r.kind!=='swiss';
      const stageKey=edition.key+'/'+(playoffs?'playoffs':'swiss');
      assert(!stages.has(r.stageId) || stages.get(r.stageId)===stageKey,'conflicting_stage');
      stages.set(r.stageId,stageKey);
    }
  }
  const frozen={format:'h2-round-structure-rehearsal-v1',syntheticOnly:true,plan,limits,frozenAt:recordedAt};
  return seal({...frozen,planSha256:registrationDigest(frozen),previousSha256:null,recordedAt,
    counts,pendingSeries:counts.series,status:'awaiting_rounds',publications:[],
    boundEditions:plan.editions.map(({key})=>({key,slots:[]})),
    registrationPerformed:false,collectionAllowed:false,scoringAllowed:false,activationAllowed:false});
}

// Resolve explicit organizer references first. Only a singleton can be inferred by time.
function matchSlots(batch,round,used,excluded) {
  assert(batch.slots.length===round.series && batch.meetings.length===round.series,'incomplete_round');
  const available=new Map();
  for (const meeting of batch.meetings) {
    const {matchId,scheduledAt}=meeting;
    assert(!used.has(matchId) && !available.has(matchId),'duplicate_meeting');
    assert(meeting.editionId===batch.editionId && meeting.stageId===round.stageId &&
      meeting.bestOf===round.bestOf && scheduledAt>=round.from && scheduledAt<round.until,'meeting_outside_round');
    available.set(matchId,meeting);
  }
  const bound=[];
  function take(slot,matchId) {
    const meeting=available.get(matchId);
    assert(meeting && meeting.scheduledAt===slot.scheduledAt,'organizer_provider_disagreement');
    available.delete(matchId);
    bound.push({...meeting,round:round.round,position:slot.position,excluded:excluded.has(matchId)});
  }
  for (const [i,slot] of batch.slots.entries()) {
    assert.equal(slot.position,i+1,'invalid_slot_position');
    if (slot.meetingId!==null) take(slot,slot.meetingId);
  }
  for (const slot of batch.slots) if (slot.meetingId===null) {
    const matches=[...available.values()].filter(m=>m.scheduledAt===slot.scheduledAt);
    assert.equal(matches.length,1,'ambiguous_or_missing_meeting');
    take(slot,matches[0].matchId);
  }
  return bound.sort((a,b)=>a.position-b.position);
}

function verifiedBody(receipt,expectedSha256) {
  const {fingerprint,...body}=receipt;
  assert(fingerprint===expectedSha256 && registrationDigest(body)===expectedSha256,'round_fingerprint_mismatch');
  assert(body.syntheticOnly===true && body.format==='h2-round-structure-rehearsal-v1','rehearsal_required');
  return body;
}

export function roundPublication(input) {
  const batch=publication.parse(input);
  batch.slots.sort((a,b)=>a.position-b.position);
  batch.meetings.sort((a,b)=>a.matchId<b.matchId?-1:a.matchId>b.matchId?1:0);
  // One page can supply multiple rounds. Keep the original observation on an identical repoll.
  const {observedAt,...schedule}=batch;
  return {batch,digest:registrationDigest(schedule)};
}

export function bindRound(receipt,expectedSha256,input,recordedAt) {
  const body=verifiedBody(receipt,expectedSha256);
  clock.parse(recordedAt);
  const {batch,digest}=roundPublication(input);
  const {observedAt}=batch;
  assert(body.frozenAt<=observedAt && observedAt<=recordedAt && body.recordedAt<=recordedAt,'invalid_publication_clock');
  const {editionId,round}=batch;
  const edition=body.plan.editions.find(e=>e.editionId===editionId);
  const target=edition?.rounds[round-1];
  assert(target && target.stageId===batch.stageId && target.bestOf===batch.bestOf,'round_outside_structure');
  const previous=body.publications.find(p=>p.editionId===editionId && p.round===round);
  if (previous) {
    assert.equal(previous.digest,digest,'round_already_bound');
    return receipt;
  }
  // Do not skip a missed round and quietly reduce the denominator.
  for (const e of body.plan.editions) for (const r of e.rounds) {
    if (r.from<=recordedAt) assert(body.publications.some(p=>p.editionId===e.editionId && p.round===r.round),
      'round_deadline_reached');
  }
  const used=new Set(body.boundEditions.flatMap(s=>s.slots.map(slot=>slot.matchId)));
  const excluded=new Set(Object.values(body.plan.exclusions).flatMap(v=>v.pandaScoreMeetingIds));
  const slots=matchSlots(batch,target,used,excluded);
  const boundEditions=body.boundEditions.map(s=>s.key===edition.key ? {...s,slots:[...s.slots,...slots]
    .sort((a,b)=>a.round-b.round || a.position-b.position)} : s);
  const pendingSeries=body.pendingSeries-slots.length;
  return seal({...body,recordedAt,previousSha256:expectedSha256,boundEditions,pendingSeries,
    publications:[...body.publications,{editionId,round,observedAt,recordedAt,digest}],
    status:pendingSeries?'awaiting_rounds':'schedule_bound'});
}

// Never pass a partially bound schedule to a screen that derives its denominator from supplied slots.
export function screenRoundMembership(receipt,expectedSha256,bindings,latest) {
  const body=verifiedBody(receipt,expectedSha256);
  assert(body.pendingSeries===0 && body.status==='schedule_bound','rounds_incomplete');
  const current=inventories.parse(latest);
  const checked=z.array(membership).max(body.counts.series).parse(bindings);
  const result=screenJointExclusions({syntheticOnly:true,scopes:body.boundEditions},checked,
    [...Object.values(body.plan.exclusions),...Object.values(current)]);
  assert.equal(result.scheduledSeries,body.counts.series,'series_count_changed');
  return {...result,syntheticOnly:true,scheduleSha256:expectedSha256,latestSha256:registrationDigest(current),
    registrationPerformed:false,collectionAllowed:false,scoringAllowed:false,activationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  assert.equal(process.argv.length,2,'synthetic_demo_only');
  const {roundFixture,freezeAt,publication:example}=await import('../../tests/fixtures/h2-rounds.mjs');
  const plan=roundFixture();
  let head=freezeRounds(plan,freezeAt);
  const initialSha256=head.fingerprint;
  for (const [i,edition] of plan.editions.entries()) for (const {round} of edition.rounds) {
    const batch=example(i,round);
    head=bindRound(head,head.fingerprint,batch,batch.observedAt);
  }
  console.log(JSON.stringify({syntheticOnly:true,initialSha256,finalSha256:head.fingerprint,
    rounds:head.publications.length,counts:head.counts,pendingSeries:head.pendingSeries,status:head.status,
    registrationPerformed:head.registrationPerformed,collectionAllowed:head.collectionAllowed,
    scoringAllowed:head.scoringAllowed,activationAllowed:head.activationAllowed},null,2));
}
