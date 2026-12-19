// Explicit operator links are diagnostic evidence only. They never enter schedule slots.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';

const key='fissure-2027-january';
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const slot=z.string().trim().min(1);
const linksSchema=z.strictObject({
  format:z.literal('h2-fissure-reviewed-links-v1'),key:z.literal(key),cycleSha256:hash,
  reviewedAt:z.iso.datetime({precision:3}),
  links:z.array(z.strictObject({slot,meetingId:id})).min(1).max(100)
}).refine(({links})=>new Set(links.map(l=>l.slot)).size===links.length &&
  new Set(links.map(l=>l.meetingId)).size===links.length,'duplicate_fissure_link');
const reviewSchema=z.object({
  key:z.literal(key),sourceSha256:hash,url:z.url(),editionId:id.nullable(),observedAt:z.iso.datetime({offset:true}),
  publication:z.enum(['dates_only','partial','complete_main_event']),
  fixtures:z.array(z.strictObject({slot,stageId:id,bestOf:z.literal([1,2,3,5]),scheduledAt:z.iso.datetime({offset:true}),
    teamIds:z.array(id).max(2).refine(ids=>new Set(ids).size===ids.length)}))
}).refine(r=>new Set(r.fixtures.map(f=>f.slot)).size===r.fixtures.length,'duplicate_fissure_slot');

// The full watch digest also covers unrelated games and polling clocks. Check each
// row against the pinned watch so that another game's delay does not revoke a link.
export function meetingDigest({editionId,stageId,matchId,scheduledAt,bestOf,teamIds}) {
  return sha(JSON.stringify([editionId,stageId,matchId,Date.parse(scheduledAt),bestOf,[...teamIds].sort()]));
}

export async function archiveFissureLinks(organizers,directory,reviewSha256) {
  let bytes;
  try {bytes=await readFile(join(organizers,key+'.links.json'));}
  catch (error) {if (error.code==='ENOENT') return null; throw error;}
  linksSchema.parse(JSON.parse(bytes));
  const review=await readFile(join(organizers,key+'.review.json'));
  assert.equal(sha(review),hash.parse(reviewSha256),'fissure_review_changed_during_cycle');
  reviewSchema.parse(JSON.parse(review));
  const digest=sha(bytes);
  await publishArchiveBytes(join(directory,'fissure-organizer-review-'+reviewSha256+'.json'),review);
  await publishArchiveBytes(join(directory,'fissure-reviewed-links-'+digest+'.json'),bytes);
  return digest;
}

export function compareFissureLinks(original,current,reviewInput,linksInput) {
  const links=linksSchema.parse(linksInput);
  const review=reviewSchema.parse(reviewInput);
  const prior=original.draft, now=current.draft;
  assert.equal(links.cycleSha256,prior.cycleSha256,'wrong_fissure_link_cycle');
  const pin=prior.providerChecklist, live=now.providerChecklist;
  const empty=reason=>({reason,confirmed:[],pending:live?.needsExplicitLink ?? null});
  if (!live) return empty('provider_unavailable');
  if (prior.status!=='explicit_links_required' || !pin?.references || !original.reviewedCard ||
      !current.reviewedCard || now.status!=='explicit_links_required') return empty('card_unverified');
  const card=prior.cards[0], latest=now.cards[0];
  if (card.receiptSha256!==latest.receiptSha256 || card.document.url!==review.url ||
    card.document.sourceSha256!==review.sourceSha256 || review.publication!=='complete_main_event' ||
    original.reviewFileSha256!==current.reviewFileSha256) return empty('card_or_review_changed');
  if (pin.editionId!==live.editionId || review.editionId!==pin.editionId) return empty('edition_changed');
  const reviewed=Date.parse(links.reviewedAt);
  const checked=Date.parse(z.iso.datetime({precision:3}).parse(current.linkCheckedAt ?? now.cycleCheckedAt));
  const watchAt=Date.parse(current.watchCheckedAt ?? now.cycleCheckedAt);
  if (Date.parse(now.cycleCheckedAt)<Date.parse(prior.cycleCheckedAt) ||
    watchAt<Date.parse(original.watchCheckedAt ?? prior.cycleCheckedAt) ||
    reviewed<Date.parse(prior.cycleCheckedAt) || reviewed<Date.parse(review.observedAt) ||
    reviewed>checked || checked<Date.parse(now.cycleCheckedAt) || checked-watchAt>86400000 ||
    checked>=Date.parse(card.cutoffAt) || checked>=Date.parse(latest.cutoffAt))
    return empty('outside_review_window');

  const fixtures=new Map(review.fixtures.map(f=>[f.slot,f]));
  const originalRows=new Map(pin.references.map(r=>[r.matchId,r]));
  const currentHashes=new Map(live.references ? live.references.map(r=>[r.matchId,meetingDigest(r)])
    : Object.entries(current.reviewOnlyHashes ?? {}));
  const confirmed=new Set();
  for (const {slot,meetingId} of links.links) {
    const official=fixtures.get(slot), row=originalRows.get(meetingId);
    if (!official || !row || !live.needsExplicitLink.includes(meetingId)) continue;
    if (official.teamIds.length!==2 || row.teamIds.length!==2 ||
        Date.parse(row.scheduledAt)<=checked) continue;
    const expected=meetingDigest(row);
    if (meetingDigest({...official,matchId:meetingId,editionId:review.editionId})===expected &&
        currentHashes.get(meetingId)===expected) confirmed.add(meetingId);
  }
  const pending=live.needsExplicitLink.filter(id=>!confirmed.has(id));
  return {reason:pending.length ? 'links_pending' : 'all_links_confirmed',confirmed:[...confirmed].sort(),pending};
}

export async function applyFissureLinks(current,read,readCycle) {
  const {draft,linkReviewSha256,reviewFileSha256}=current;
  const links=linksSchema.parse(await read('fissure-reviewed-links',linkReviewSha256));
  const review=await read('fissure-organizer-review',reviewFileSha256);
  const original=await readCycle(links.cycleSha256);
  const {reason,confirmed,pending}=compareFissureLinks(original,current,review,links);
  draft.linkReview={sha256:linkReviewSha256,reviewFileSha256,reviewedAt:links.reviewedAt,checkedAt:current.linkCheckedAt,
    cycleSha256:links.cycleSha256,watchSha256:original.draft.watchSha256,reason,confirmedMeetingIds:confirmed};
  if (draft.providerChecklist) draft.providerChecklist.needsExplicitLink=pending;
  if (reason==='all_links_confirmed') draft.status='links_confirmed';
}
