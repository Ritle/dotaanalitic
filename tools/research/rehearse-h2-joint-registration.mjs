import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {registrationDigest} from './conditional-registration.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {reviewJointWindow} from './check-h2-joint-window.mjs';

const selectionBytes = await readFile(new URL('../../docs/evidence/h2-january-joint-window-owner-selection-20261211.json',import.meta.url));
const selection = JSON.parse(selectionBytes);
const policyBytes = await readFile(new URL('./player-hero-conditional-future-policy.json',import.meta.url));
const policy = JSON.parse(policyBytes);
const keys = selection.scope.map(event => event.key);
function clock(value) {
  const parsed = Date.parse(value);
  assert(Number.isFinite(parsed) && new Date(parsed).toISOString() === value,'invalid_clock');
  return parsed;
}

export function rehearseJointRegistration(input, candidateDigest, recordedAt) {
  const now = clock(recordedAt);
  assert.equal(input.syntheticOnly,true,'synthetic_schedule_required');
  assert.equal(candidateDigest,selection.candidateSha256,'candidate_changed');
  const observed = clock(input.watch.checkedAt);
  assert(observed <= now && now - observed <= 86400000,'watch_not_current');
  // Inspect the provider capture at observation time. The admission clock is checked against both full schedules below.
  const review = reviewJointWindow(input.watch,observed);
  assert.equal(review.selectionSha256,sha(selectionBytes),'selection_changed');
  assert.equal(review.parentPolicySha256,sha(policyBytes),'policy_changed');
  assert(review.pooledObserved?.canMeetCountFloors,'insufficient_observed_schedule');
  assert.equal(input.organizers.length,keys.length,'both_organizers_required');
  const scopes = keys.map(key => {
    const organizer = input.organizers.find(event => event.key === key);
    assert(organizer?.tier === 1 && organizer.stage === 'main_event' && organizer.complete === true,'incomplete_official_scope');
    assert(clock(organizer.observedAt) <= now,'future_organizer_evidence');
    const provider = input.watch.reviews.find(event => event.key === key);
    const byId = (a,b) => a.matchId.localeCompare(b.matchId,'en');
    const slots = provider.slots.map(({matchId,bestOf,scheduledAt}) => ({matchId,bestOf,scheduledAt})).sort(byId);
    assert.deepEqual([...organizer.slots].sort(byId),slots,'schedule_disagreement');
    return {key,observedAt:organizer.observedAt,slots};
  });
  const earliest = scopes.flatMap(scope => scope.slots.map(slot => slot.scheduledAt)).sort()[0];
  assert(now < clock(earliest),'registration_deadline_reached');
  const window = selection.proposedWindow;
  assert.equal(clock(window.assessmentAt)-clock(window.untilExclusive),policy.evaluation.outcomeGraceDays*86400000);
  const body = {format:'h2-joint-registration-rehearsal-v1',syntheticOnly:true,recordedAt,earliestSeriesAt:earliest,
    selectionSha256:review.selectionSha256,policySha256:review.parentPolicySha256,candidateSha256:review.candidateSha256,
    inputSha256:registrationDigest(input),window:{from:window.fromInclusive,until:window.untilExclusive,assessmentAt:window.assessmentAt},
    scopes,counts:review.pooledObserved,floors:review.floors,registrationPerformed:false,collectionAllowed:false,activationAllowed:false};
  return {...body,fingerprint:registrationDigest(body)};
}

export function replayJointRehearsal(receipt,input,candidateDigest) {
  assert.deepEqual(receipt,rehearseJointRegistration(input,candidateDigest,receipt.recordedAt),'rehearsal_changed');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [output,...extra] = process.argv.slice(2);
  assert(/^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'') && !extra.length,'usage: rehearse-h2-joint-registration .tools/NEW_REPORT.json');
  const {jointRehearsalFixture,recordedAt} = await import('../../tests/fixtures/h2-joint-registration.mjs');
  const input = jointRehearsalFixture();
  const candidatePath = new URL('../../'+policy.candidate.artifactPath,import.meta.url);
  const receipt = rehearseJointRegistration(input,sha(await readFile(candidatePath)),recordedAt);
  await writeFile(output,JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
  replayJointRehearsal(JSON.parse(await readFile(output)),input,sha(await readFile(candidatePath)));
  console.log(JSON.stringify({output,fingerprint:receipt.fingerprint,counts:receipt.counts,earliest:receipt.earliestSeriesAt}));
}
