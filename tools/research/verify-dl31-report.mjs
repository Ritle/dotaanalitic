import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bindingV2Sha as sha,parseBindingEvidenceJson as parse} from './conditional-tournament-binding-v2.mjs';
import {candidates,catalogStatus,catalogUrls,hasCatalogCandidates,readDl31SchedulePolicy} from './check-dl31-catalogs.mjs';
import {prepareDl31Schedule,reviewDl31Schedule} from './review-dl31-schedule.mjs';

function utcMillis(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  assert(Number.isFinite(time) && new Date(time).toISOString() === value,'invalid_report_time');
  return time;
}
const parseBytes = bytes => parse(bytes.toString('utf8'));

async function pinnedFile(directory, name, digest) {
  assert(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest),'invalid_digest');
  const bytes = await readFile(join(directory,name));
  assert.equal(sha(bytes),digest,'digest_mismatch_' + name);
  return bytes;
}

async function verifySchedule(directory, report, editions, lastCatalogAt) {
  const {schedule,sources} = report;
  if (schedule === undefined) return;
  if (schedule.status === 'catalog_candidates_required') {
    assert(!hasCatalogCandidates(sources),'catalog_candidates_already_available');
    assert.deepEqual(schedule,{status:'catalog_candidates_required'});
    return;
  }

  assert(['schedule_counts_match','schedule_fixtures_match','schedule_fixtures_pending','schedule_fixtures_disagree']
    .includes(schedule.status),'schedule_capture_incomplete');
  assert(hasCatalogCandidates(sources),'catalog_candidates_required');
  const {schedulePages,organizerSha256,reviewSha256,proposalSha256,policySha256,...summary} = schedule;
  assert(Array.isArray(schedulePages),'missing_schedule_pages');
  const [organizerBytes,reviewBytes,inputs] = await Promise.all([
    pinnedFile(directory,'organizer',organizerSha256),
    pinnedFile(directory,'organizer-review.json',reviewSha256),
    readDl31SchedulePolicy(),
  ]);
  if (proposalSha256 !== undefined || policySha256 !== undefined) {
    assert.equal(inputs.proposalSha256,proposalSha256,'proposal_digest_mismatch');
    assert.equal(inputs.policySha256,policySha256,'policy_digest_mismatch');
  }
  const edition = editions.find(row => String(row.id) === sources.editions.ids[0]);
  const review = prepareDl31Schedule(inputs.proposal.scope,parseBytes(reviewBytes),edition,sha(organizerBytes));
  let usedPages = 0;
  let previousAt = lastCatalogAt;
  const reportAt = utcMillis(report.checkedAt);
  const recomputed = await reviewDl31Schedule(review,inputs.proposal.window,inputs.policy,async (url,n) => {
    const page = schedulePages[usedPages++];
    const filename = 'schedule-' + n;
    assert(page?.file === filename && page.url === url.href,'unexpected_schedule_page');
    const capturedAt = utcMillis(page.fetchedAt);
    assert(capturedAt >= previousAt && capturedAt <= reportAt,'schedule_clock_out_of_order');
    previousAt = capturedAt;
    const body = parseBytes(await pinnedFile(directory,filename,page.sha256));
    return {body,page:page.page,fetchedAt:page.fetchedAt};
  });
  assert.equal(usedPages,schedulePages.length,'extra_schedule_pages');
  assert.deepEqual(JSON.parse(JSON.stringify(recomputed)),summary,'schedule_summary_differs');
}

export async function readVerifiedDl31Report(directory, digest) {
  const report = parseBytes(await pinnedFile(directory,'report.json',digest));
  assert(report.format === 'dl31-catalog-precheck-v1' && report.registrationPerformed === false,'unexpected_report');
  const reportAt = utcMillis(report.checkedAt);
  assert.deepEqual(Object.keys(report.sources).sort(),Object.keys(catalogUrls).sort(),'unexpected_catalog_sources');

  let editions;
  let lastCatalogAt = -Infinity;
  for (const [key,url] of Object.entries(catalogUrls)) {
    const source = report.sources[key];
    assert(source?.url === url && !source.error,'catalog_capture_incomplete_' + key);
    const capturedAt = utcMillis(source.fetchedAt);
    assert(capturedAt >= lastCatalogAt && capturedAt <= reportAt,'catalog_clock_out_of_order');
    lastCatalogAt = capturedAt;
    const body = parseBytes(await pinnedFile(directory,key,source.sha256));
    assert.deepEqual(candidates(key,body,source.page),source.ids,'catalog_summary_differs_' + key);
    if (key === 'editions') editions = body;
  }
  assert.equal(catalogStatus(report.sources),report.status,'catalog_status_differs');
  await verifySchedule(directory,report,editions,lastCatalogAt);
  return report;
}

export async function verifyDl31Report(directory, digest) {
  const report = await readVerifiedDl31Report(directory,digest);
  const scheduleStatus = report.schedule?.status ?? null;
  return {verified:true,reportSha256:digest,checkedAt:report.checkedAt,catalogStatus:report.status,scheduleStatus};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory,digest,...extra] = process.argv.slice(2);
  assert(directory && digest && !extra.length,'usage: verify-dl31-report.mjs DIRECTORY TRUSTED_REPORT_SHA256');
  console.log(JSON.stringify(await verifyDl31Report(directory,digest),null,2));
}
