// Offline only. Keep the provider's checklist separate from organizer evidence.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {reviewJointWindow} from './check-h2-joint-window.mjs';
import {applyFissureLinks,archiveFissureLinks} from './review-h2-card-links.mjs';

const key='fissure-2027-january';
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const clock=z.iso.datetime({offset:true});
const providerReference=z.strictObject({
  matchId:id,editionId:id,stageId:id,bestOf:z.literal([1,2,3,5]),status:z.literal('not_started'),
  scheduledAt:clock,teamIds:z.array(id).max(2).refine(teams=>new Set(teams).size===teams.length)
});
const receiptSchema=z.strictObject({
  format:z.literal('h2-first-fissure-card-v1'),
  url:z.string().regex(/^https:\/\/fissure\.pro\/events\/[A-Za-z0-9_-]{1,120}$/),
  observedAt:clock,cutoffAt:clock,sourceSha256:hash,catalogueSha256:hash,
  startDate:z.iso.date(),endDate:z.iso.date()
});

async function checkedJson(path,digest) {
  const bytes=await readFile(path);
  assert.equal(sha(bytes),hash.parse(digest),'h2_archive_digest_mismatch');
  return JSON.parse(bytes);
}

// Never follow machine-specific paths supplied by a saved report. The SHA of the
// URL identifies the card, and only the hash of the source identifies a revision.
export async function readArchivedCard(directory,card) {
  const root=join(directory,'first-cards',sha(card.url));
  const folder=card.firstVersion ? join(root,'revisions',hash.parse(card.sourceSha256)) : root;
  const receipt=receiptSchema.parse(await checkedJson(join(folder,'receipt.json'),card.receiptSha256));
  assert(receipt.url===card.url && receipt.sourceSha256===card.sourceSha256 &&
    receipt.observedAt===card.observedAt,'first_card_receipt_mismatch');
  const deadline=Date.parse(receipt.startDate+'T00:00:00+14:00');
  assert(receipt.startDate<=receipt.endDate && receipt.startDate<='2027-01-17' && receipt.endDate>='2027-01-09' &&
    Date.parse(receipt.observedAt)<Date.parse(receipt.cutoffAt) && Date.parse(receipt.cutoffAt)<=deadline,
    'fissure_card_outside_window');
  const source=await readFile(join(folder,key+'.source'));
  assert(source.length && sha(source)===receipt.sourceSha256,'fissure_card_source_changed');
  return receipt;
}

async function draftCard(directory,card,cycleAt) {
  const receipt=await readArchivedCard(directory,card);
  assert(Date.parse(receipt.observedAt)<=Date.parse(cycleAt),'future_card');
  if (card.firstVersion) {
    const first=await readArchivedCard(directory,{...card.firstVersion,url:card.url});
    assert(first.sourceSha256!==receipt.sourceSha256,'duplicate_first_card');
  }
  // Old receipts attest fetch time only. Neither filesystem timestamps nor the
  // cycle's checkedAt prove when the organizer published or the receipt was stored.
  return {receiptSha256:card.receiptSha256,firstReceiptSha256:card.firstVersion?.receiptSha256 ?? card.receiptSha256,
    catalogueSha256:receipt.catalogueSha256,cutoffAt:receipt.cutoffAt,
    catalogueDates:{start:receipt.startDate,end:receipt.endDate},
    document:{url:receipt.url,sourceSha256:receipt.sourceSha256,observedAt:receipt.observedAt,
      publishedAt:null,recordedAt:null,round:null,fixtures:[]}};
}

function providerChecklist(provider) {
  const pending=provider.status==='organizer_schedule_uncorroborated';
  const visible=provider.status==='provider_schedule_pending_official_crosscheck';
  if (!visible && !pending) return null;
  const ids=pending ? provider.reviewOnlyMeetingIds : provider.slots.map(slot=>slot.matchId);
  if (!ids?.length) return null;
  const pendingIds=z.array(id).max(100).parse(ids);
  assert(new Set(pendingIds).size===pendingIds.length,'duplicate_pending_meeting');
  const editions=new Set(provider.stages.map(stage=>id.parse(stage.editionId)));
  assert(editions.size===1,'ambiguous_provider_edition');
  const [editionId]=editions;
  if (pending) assert(!provider.slots.length,'uncorroborated_slots_visible');
  const references=visible ? provider.slots.map(slot=>providerReference.parse(slot)) : null;
  if (references) assert(references.every(s=>s.editionId===editionId &&
    provider.stages.some(stage=>stage.id===s.stageId)),'wrong_card_stage');
  return {editionId,needsExplicitLink:pendingIds.sort(),references};
}

// A single pinned cycle fixes both source observations. Do not mix the newest
// file in each directory with the cards of an earlier watch.
export async function prepareCardLinks(directory,cycleSha256,{organizers,now=Date.now}={}) {
  const read=(name,digest)=>checkedJson(join(directory,name+'-'+hash.parse(digest)+'.json'),digest);
  const load=pin=>readCardCycle(directory,pin,read);
  const current=await load(cycleSha256);
  const {draft}=current;
  if (organizers) {
    current.linkReviewSha256=await archiveFissureLinks(organizers,directory,current.reviewFileSha256);
    assert(current.linkReviewSha256,'missing_fissure_links');
    current.linkCheckedAt=new Date(now()).toISOString();
  }
  if (current.linkReviewSha256) await applyFissureLinks(current,read,load);
  const bytes=Buffer.from(JSON.stringify(draft,null,2)+'\n');
  const sha256=sha(bytes);
  const path=join(directory,'fissure-links-draft-'+sha256+'.json');
  await publishArchiveBytes(path,bytes);
  return {path,sha256,status:draft.status,cards:draft.cards.length,
    needsExplicitLink:draft.providerChecklist?.needsExplicitLink ?? null,
    ...(draft.linkReview && {linkReview:draft.linkReview})};
}

async function readCardCycle(directory,cycleSha256,read) {
  const cycle=await read('organizers',cycleSha256);
  assert(!cycle.linkReviewInvalid,'invalid_fissure_link_input');
  const summary=await read('summary',cycle.summarySha256);
  const watch=await read('watch',summary.watchSha256);
  const checkedAt=Date.parse(clock.parse(cycle.checkedAt));
  assert(cycle.format==='h2-organizer-cycle-v1' && summary.format==='h2-joint-readiness-summary-v2' &&
    summary.watchCheckedAt===watch.checkedAt && Date.parse(summary.checkedAt)<=checkedAt &&
    Date.parse(watch.checkedAt)<=Date.parse(summary.checkedAt),'inconsistent_card_cycle');
  const window=reviewJointWindow(watch,Date.parse(summary.checkedAt));
  assert(summary.selectionSha256===window.selectionSha256,'wrong_card_selection');
  const pages=cycle.pages.filter(p=>p.key===key);
  assert(pages.length===1,'missing_fissure_page');
  const catalogue=pages[0].catalogue;
  const cards=(catalogue?.firstCards ?? []).filter(card=>card.status==='archived');
  const provider=watch.reviews.find(r=>r.key===key);
  const checklist=window.watchStatus==='fresh' ? providerChecklist(provider) : null;
  assert(new Set(cards.map(c=>c.url)).size===cards.length,'duplicate_archived_card');
  assert(cards.every(card=>catalogue.candidates?.some(c=>c.url===card.url)),'card_not_in_catalogue');
  const drafts=await Promise.all(cards.map(card=>draftCard(directory,card,cycle.checkedAt)));
  const ambiguous=cards.length>1 || catalogue?.candidateCount>1 || catalogue?.unresolvedCount>0;
  const status=!cards.length ? 'no_archived_card' : ambiguous ? 'review_candidates' :
    !checklist ? 'awaiting_provider_ids' : 'explicit_links_required';
  const draft={format:'h2-fissure-links-draft-v1',key,status,cycleSha256,cycleCheckedAt:cycle.checkedAt,
    summarySha256:cycle.summarySha256,watchSha256:summary.watchSha256,providerStatus:provider.status,
    providerChecklist:checklist,cards:drafts,identityIndependentlyVerified:false,registrationPerformed:false,
    collectionAllowed:false,scoringAllowed:false,activationAllowed:false};
  return {draft,linkReviewSha256:cycle.linkReviewSha256,linkCheckedAt:cycle.linkCheckedAt,
    watchCheckedAt:watch.checkedAt,reviewFileSha256:summary.reviewFileSha256?.[key],
    reviewOnlyHashes:provider.reviewOnlyMeetingHashes,
    reviewedCard:pages[0].status==='document_unchanged' && catalogue?.status==='reviewed_candidate' &&
      drafts.length===1 && pages[0].reviewedSha256===drafts[0].document.sourceSha256 &&
      pages[0].url===drafts[0].document.url};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [directory,cycleSha,...args]=process.argv.slice(2);
  assert(directory && cycleSha && (!args.length || (args.length===2 && args[0]==='--review' && args[1])),
    'usage: prepare-h2-card-links.mjs DIRECTORY ORGANIZERS_SHA256 [--review ORGANIZERS]');
  console.log(JSON.stringify(await prepareCardLinks(directory,cycleSha,{organizers:args[1]}),null,2));
}
