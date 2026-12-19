import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {readOrganizerDocuments} from './compare-h2-organizer-schedules.mjs';
import {reviewJointWindow} from './check-h2-joint-window.mjs';
import {checkH2FutureWatch,newestCatalogue,watchOrganizerPublications} from './check-h2-future-watch.mjs';

const keys=['fissure-2027-january','dreamleague-31'];
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[1-9]\d{0,18}$/);
const clock=z.iso.datetime({offset:true});
const stage=z.object({id,editionId:id,leagueId:id,beginAt:clock});
const slot=z.object({matchId:id,stageId:id,editionId:id,scheduledAt:clock,bestOf:z.number().int().positive(),
  status:z.literal('not_started'),teamIds:z.array(id).max(2).refine(ids=>new Set(ids).size===ids.length)});
const marker=z.strictObject({page:digest.optional(),cards:digest.optional(),stages:digest.optional(),
  fixtures:digest.optional(),pairs:digest.optional()});
const interval=60*60*1000;

async function pinned(directory,name,hash) {
  const bytes=await readFile(join(directory,name+'-'+digest.parse(hash)+'.json'));
  assert.equal(sha(bytes),hash,'publication_digest_mismatch');
  return JSON.parse(bytes);
}

// Compare observations, never poll timestamps, response order, or unrelated HTML.
// An unavailable source must not withdraw a previous observation or re-announce it on recovery.
function editionStatus(row,page,previous={}) {
  const key=row.key, changes=[], markers={...marker.parse(previous)};
  function observe(field,items) {
    if (items===null) return;
    const value=sha(JSON.stringify(items.map(item=>JSON.stringify(item)).sort()));
    if (value!==markers[field] && (items.length || markers[field])) changes.push(field);
    markers[field]=value;
  }
  const closed=['watch_deadline_reached','watch_window_reached'].includes(row.status) ||
    page.status==='watch_deadline_reached';
  const unavailable=['source_unavailable','checker_unavailable','invalid_reference'];
  const catalogue=page.catalogue;
  const organizerFailed=unavailable.includes(page.status) || unavailable.includes(catalogue?.status) ||
    unavailable.includes(page.linkedPage?.status) || unavailable.includes(page.editionRoute?.status) ||
    catalogue?.firstCards?.some(card=>card.status==='capture_incomplete');
  const providerFailed=row.status==='source_check_incomplete';
  const stages=closed || (providerFailed && !row.stages.length) ? null : z.array(stage).parse(row.stages);
  const meetings=!closed && ['provider_schedule_pending_official_crosscheck','no_future_match_rows'].includes(row.status)
    ? z.array(slot).parse(row.slots) : null;
  const pairs=meetings?.filter(m=>m.teamIds.length===2) ?? null;
  observe('stages',stages?.map(s=>[s.leagueId,s.editionId,s.id,s.beginAt]) ?? null);
  observe('fixtures',meetings?.map(m=>[m.editionId,m.stageId,m.matchId,m.bestOf,m.scheduledAt]) ?? null);
  observe('pairs',pairs?.map(m=>[m.editionId,m.matchId,...[...m.teamIds].sort()]) ?? null);

  const cards=catalogue?.firstCards?.filter(c=>c.status==='archived') ?? [];
  if (!closed && catalogue && !unavailable.includes(catalogue.status) && catalogue.status!=='review_layout'
      && !catalogue.firstCards?.some(c=>c.status==='capture_incomplete')) {
    observe('cards',cards.map(c=>[c.url,digest.parse(c.sourceSha256)]));
  }
  const reviewNeeded=['section_changed','document_changed','review_layout','review_redirect','review_event_page'].includes(page.status)
    || [page.linkedPage,page.editionRoute].some(link=>link?.status==='review_event_page')
    || catalogue?.status==='review_layout' || catalogue?.unresolvedCount>0;
  if (!closed && !organizerFailed) {
    observe('page',reviewNeeded ? [[page.status,page.observedSectionSha256 ?? page.observedSha256,
      page.linkedPage?.status,page.editionRoute?.status,page.editionRoute?.redirectSha256,catalogue?.status]] : []);
  }
  const health=closed ? 'closed' : providerFailed || organizerFailed ? 'incomplete' : 'ok';
  const report={key,health,provider:row.status,organizer:page.status,catalogue:catalogue?.status ?? null,
    linkedPage:page.linkedPage?.status ?? null,editionRoute:page.editionRoute?.status ?? null,
    cardCount:catalogue && !organizerFailed && catalogue.status!=='review_layout' ? cards.length : null,
    stageIds:stages?.map(s=>s.id).sort() ?? null,meetingCount:meetings?.length ?? null,
    pairedMeetingIds:pairs?.map(m=>m.matchId).sort() ?? null,changes};
  return {report,markers};
}

export function publicationSummary(watch,organizers,previous={}) {
  reviewJointWindow(watch,Date.parse(watch.checkedAt));
  assert(organizers.format==='h2-organizer-cycle-v1' && organizers.pages.length===2 &&
    Date.parse(clock.parse(organizers.checkedAt))>=Date.parse(watch.checkedAt),'invalid_organizer_cycle');
  const editions=[],markers={};
  for (const key of keys) {
    const row=watch.reviews.find(r=>r.key===key),page=organizers.pages.find(p=>p.key===key);
    assert(row && page,'missing_publication_source');
    const result=editionStatus(row,page,previous[key]);
    editions.push(result.report);
    markers[key]=result.markers;
  }
  const status=editions.some(e=>e.health==='incomplete') ? 'incomplete' :
    editions.every(e=>e.health==='closed') ? 'closed' :
    editions.some(e=>e.changes.length) ? 'changed' : 'unchanged';
  return {status,editions,markers,checkedAt:organizers.checkedAt,registrationPerformed:false,
    targetOutcomesRequested:false,scoringPerformed:false,activationAllowed:false};
}

// Use the original clocks and the three pinned files, never write to the live monitor.
export async function replayPublications(directory,cycleHashes) {
  let previous,checkedAt=-Infinity;
  const reports=[];
  for (const hash of cycleHashes) {
    const organizers=await pinned(directory,'organizers',hash);
    const summary=await pinned(directory,'summary',organizers.summarySha256);
    const watch=await pinned(directory,'watch',summary.watchSha256);
    assert(summary.format==='h2-joint-readiness-summary-v2' && summary.watchCheckedAt===watch.checkedAt &&
      checkedAt<=Date.parse(watch.checkedAt) && Date.parse(watch.checkedAt)<=Date.parse(summary.checkedAt) &&
      Date.parse(summary.checkedAt)<=Date.parse(organizers.checkedAt),'invalid_publication_order');
    const {markers,...report}=publicationSummary(watch,organizers,previous);
    previous=markers;
    checkedAt=Date.parse(watch.checkedAt);
    reports.push({cycleSha256:hash,...report});
  }
  return reports;
}

async function currentPoll(directory) {
  let hash;
  try {hash=(await readFile(join(directory,'latest.sha256'),'utf8')).trim();}
  catch (error) {if (error.code==='ENOENT') return null; throw error;}
  const poll=await pinned(directory,'poll',hash);
  assert.equal(poll.format,'h2-publication-poll-v1');
  return {hash,poll};
}

export async function publicationStatus(directory) {
  const current=await currentPoll(directory);
  return current ? {sha256:current.hash,...current.poll.report} : {status:'not_started'};
}

// Called under the same PostgreSQL advisory lock as the manual H2 check.
// The lock covers reading the last receipt, provider requests and atomic publication.
export async function pollPublications({directory,organizers,read,refreshCatalogue,
  observePages=watchOrganizerPublications,now=Date.now}) {
  const last=await currentPoll(directory);
  const started=now();
  if (last) {
    const checked=Date.parse(clock.parse(last.poll.report.checkedAt));
    assert(started>=checked,'publication_clock_rollback');
    if (started-checked<interval || last.poll.report.status==='closed') {
      return {status:last.poll.report.status==='closed' ? 'closed' : 'cached',lastStatus:last.poll.report.status,sha256:last.hash,
        checkedAt:last.poll.report.checkedAt};
    }
  }
  const documents=await readOrganizerDocuments(organizers);
  assert(keys.every(k=>documents[k]),'missing_organizer_documents');
  await mkdir(directory,{recursive:true,mode:0o700});
  let catalogueSha256;
  async function loadDl31Catalogue(deadline) {
    let selected=await newestCatalogue(directory,now());
    if (['catalogue_missing','catalogue_stale','catalogue_incomplete'].includes(selected.reason)) {
      assert(now()+90000<deadline,'watch_deadline_reached');
      await refreshCatalogue({baseDirectory:directory});
      selected=await newestCatalogue(directory,now());
    }
    assert(selected.bytes && now()<deadline,'catalogue_unavailable');
    catalogueSha256=sha(selected.bytes);
    return selected.report;
  }
  const watch=await checkH2FutureWatch({read,documents,loadDl31Catalogue,now});
  const pages=await observePages(organizers,documents,join(directory,'first-cards'),now);
  const {markers,...report}=publicationSummary(watch,pages,last?.poll.markers);
  const bytes=Buffer.from(JSON.stringify({format:'h2-publication-poll-v1',previousSha256:last?.hash ?? null,
    catalogueSha256,watch,pages,markers,report},null,2)+'\n');
  const hash=sha(bytes);
  await publishArchiveBytes(join(directory,'poll-'+hash+'.json'),bytes);
  const pointer=join(directory,'latest.sha256'),temp=pointer+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,hash+'\n',{flag:'wx',flush:true,mode:0o600});
    await rename(temp,pointer);
  } finally {await unlink(temp).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  return {sha256:hash,...report};
}
