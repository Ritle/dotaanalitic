// Offline comparison only. An operator reviews the source and pins the normalized
// document separately. Matching two clocks must never establish a meeting ID.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {registrationDigest} from './conditional-registration.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const time=z.iso.datetime({precision:3});
const document=z.strictObject({
  round:z.int().positive(),url:z.url(),sourceSha256:digest,
  publishedAt:time.nullable(),observedAt:time,recordedAt:time,
  fixtures:z.array(z.strictObject({meetingId:id.nullable(),bestOf:z.literal([1,2,3,5]),
    teamIds:z.array(id).max(2),scheduledAt:time})).max(20)
});
const schema=z.strictObject({
  format:z.literal('h2-swiss-organizer-reviews-v1'),source:z.literal('organizer'),
  syntheticOnly:z.boolean(),editionId:id,stageId:id,documents:z.array(document).min(1)
});

export function readSwissOrganizerReview(directory,expectedSha256) {
  return {bytes:readFileSync(join(directory,'review.json')),expectedSha256,
    readSource:hash=>readFileSync(join(directory,hash+'.source'))};
}

function verifiedDocuments(input,report) {
  if (!input) return {documents:[],syntheticOnly:false};
  const {bytes,expectedSha256,readSource}=input;
  assert.equal(sha(bytes),digest.parse(expectedSha256),'organizer_review_changed');
  const review=schema.parse(JSON.parse(bytes));
  const {plan,lastRecordedAt}=report;
  assert(review.editionId===plan.editionId && review.stageId===plan.stageId,'organizer_scope_mismatch');
  // The only non-synthetic replay currently supported by the CLI is DL30 Swiss.
  assert(review.syntheticOnly || (plan.editionId==='11243' && plan.stageId==='22545'),'unsupported_edition');
  const times=new Set();
  for (const doc of review.documents) {
    const url=new URL(doc.url);
    const hosts=review.syntheticOnly ? ['organizer.invalid'] : ['pro.eslgaming.com','www.esl-one.com'];
    assert(url.protocol==='https:' && hosts.includes(url.hostname) && !url.port && !url.username && !url.password,
      'unexpected_organizer_source');
    assert(plan.rounds.some(r=>r.round===doc.round) && doc.fixtures.length<=plan.expectedMeetings,
      'organizer_scope_mismatch');
    assert((!doc.publishedAt || doc.publishedAt<=doc.observedAt) && doc.observedAt<=doc.recordedAt &&
      lastRecordedAt && doc.recordedAt<=lastRecordedAt,'invalid_organizer_clock');
    const key=doc.round+'/'+doc.recordedAt;
    assert(!times.has(key),'ambiguous_organizer_receipt');
    times.add(key);
    const ids=doc.fixtures.map(f=>f.meetingId).filter(Boolean);
    const teams=doc.fixtures.flatMap(f=>f.teamIds);
    assert(new Set(ids).size===ids.length && new Set(teams).size===teams.length,'duplicate_organizer_identity');
    const source=readSource(doc.sourceSha256);
    assert(source?.length && sha(source)===doc.sourceSha256,'organizer_source_changed');
  }
  review.documents.sort((a,b)=>a.recordedAt.localeCompare(b.recordedAt));
  return review;
}

function compareMeeting(change,round,baseline,docs,bestOf) {
  const {matchId,classification,history}=change;
  const revision=history.at(-1);
  const result=(status,reason,doc)=>({matchId,classification,status,reason,
    originalScheduledAt:change.originalScheduledAt,revisionCount:history.length,
    scheduledAt:revision?.scheduledAt ?? null,providerRecordedAt:revision?.recordedAt ?? null,
    organizerRecordedAt:doc?.recordedAt ?? null,sourceSha256:doc?.sourceSha256 ?? null});
  if (classification==='identity_conflict') return result('conflict','provider_identity_conflict');
  const teams=baseline.get(matchId).pair.split('/');
  const snapshots=docs.filter(d=>d.round===round.round && d.observedAt>=round.frozen.recordedAt);
  // A later matching row cannot silently clear an earlier explicit contradiction.
  for (const doc of docs) {
    if (doc.observedAt<round.frozen.recordedAt) continue;
    // Prefer a contradiction on the explicit link regardless of display order.
    const linked=doc.fixtures.find(f=>f.meetingId===matchId);
    if (linked && (doc.round!==round.round || linked.bestOf!==bestOf))
      return result('conflict','round_or_format_changed',doc);
    if (linked?.teamIds.some(t=>!teams.includes(t))) return result('conflict','opponent_changed',doc);
    if (doc.round!==round.round) continue;
    const others=doc.fixtures.filter(f=>f!==linked && f.teamIds.some(t=>teams.includes(t)));
    if (others.some(f=>f.meetingId)) return result('conflict','meeting_id_changed',doc);
    if (others.some(f=>f.teamIds.some(t=>!teams.includes(t)))) return result('conflict','opponent_changed',doc);
  }
  const doc=snapshots.at(-1);
  if (classification==='opponents_unverified') return result('unconfirmed','provider_pair_incomplete',doc);
  if (!doc) return result('unconfirmed','organizer_missing');
  // Require a fresh observation for the last provider revision, even on A -> B -> A.
  const previousBoundary=history.at(-2)?.recordedAt ?? round.frozen.recordedAt;
  const outdated=docs.some(d=>d.round===doc.round && (
    (d.sourceSha256===doc.sourceSha256 && d.observedAt<previousBoundary) ||
    d.observedAt>doc.observedAt || (doc.publishedAt && d.publishedAt && d.publishedAt>doc.publishedAt)));
  if (doc.observedAt<revision.fetchedAt || doc.recordedAt<revision.recordedAt ||
    outdated || (doc.publishedAt && doc.publishedAt<previousBoundary))
    return result('unconfirmed','stale_revision',doc);
  const fixture=doc.fixtures.find(f=>f.meetingId===matchId);
  if (!fixture) return result('unconfirmed',doc.fixtures.some(f=>f.teamIds.some(t=>teams.includes(t))) ?
    'explicit_link_missing' : 'meeting_missing',doc);
  if (fixture.teamIds.length!==2) return result('unconfirmed','organizer_pair_incomplete',doc);
  if (fixture.scheduledAt!==revision.scheduledAt) {
    if (history.some(h=>h.previous===fixture.scheduledAt)) return result('unconfirmed','stale_time',doc);
    return result('conflict','time_disagrees',doc);
  }
  if (doc.recordedAt>=revision.scheduledAt) return result('unconfirmed','late_receipt',doc);
  return result('matched','explicit_link_and_pair_match',doc);
}

export function compareReviewedRevisions(report,states,input) {
  const {documents,syntheticOnly}=verifiedDocuments(input,report);
  const rounds=report.rounds.map(({round,cutoffAt,frozen,status,reviews})=>({
    round,cutoffAt,frozen,status,
    comparisons:reviews.map(change=>compareMeeting(change,{round,frozen},states.get(round).baseline,
      documents,report.plan.bestOf))
  }));
  const rows=rounds.flatMap(r=>r.comparisons);
  const counts=Object.fromEntries(['matched','unconfirmed','conflict'].map(status=>
    [status,rows.filter(r=>r.status===status).length]));
  return {format:'h2-swiss-organizer-comparison-v1',syntheticOnly,plan:report.plan,
    lastRecordedAt:report.lastRecordedAt,providerReportSha256:registrationDigest(report),
    organizerReviewSha256:input?.expectedSha256 ?? null,organizerDocuments:documents.length,
    frozenMeetings:report.frozenMeetings,rounds,counts,selectionChanged:false,
    registrationPerformed:false,collectionAllowed:false,scoringAllowed:false,activationAllowed:false};
}
