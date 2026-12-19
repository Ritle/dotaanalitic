import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {createDatabase, PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget} from '../../packages/ingestion/dist/index.js';
import {PandaIdSchema} from '../../packages/ingestion/dist/pandascore/schemas.js';
import {collectDl31Catalogue,hasCatalogCandidates} from './check-dl31-catalogs.mjs';
import {requestSource} from './clock-source-http.mjs';
import {projectSchedule} from './collect-series-upcoming-stages.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {compareOrganizerSchedules,readOrganizerDocuments,readOrganizerStarts} from './compare-h2-organizer-schedules.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {buildReadinessSnapshot} from './summarize-h2-joint-readiness.mjs';
import {readUpcomingExclusionInputs} from './screen-h2-joint-exclusions.mjs';
import {h2SourceArchivePath,loadScreenSources} from './h2-screen-sources.mjs';
import {prepareCardLinks,readArchivedCard} from './prepare-h2-card-links.mjs';
import {archiveFissureLinks,meetingDigest} from './review-h2-card-links.mjs';

const windows = [
  {key:'fissure-2027-january', from:'2027-01-08T00:00:00Z', until:'2027-01-19T00:00:00Z',
    matches:/\bfissure\b/i},
  {key:'dreamleague-31', from:'2027-01-19T00:00:00Z', until:'2027-02-02T00:00:00Z',
    matches:/\bdream\s*league[\s:-]*(?:(?:season|s)[\s:-]*)?31\b/i},
];
const excluded = /qualif|division|play[ -]?in|exhibition/i;
const pageParams = {page:'1', per_page:'100'};
const ranged = (from, until) => from+','+new Date(Date.parse(until)-1000).toISOString();
const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const instant = value => typeof value === 'string' && time.test(value) ? Date.parse(value) : NaN;
const urlFor = (route, params) => {
  const url = new URL('https://api.pandascore.co/dota2/'+route);
  url.search = new URLSearchParams({...params,...pageParams});
  return url.href;
};

function projectStages(rows, window) {
  const seen = new Set(), selected = [];
  for (const row of rows) {
    const id = PandaIdSchema.parse(row.id);
    assert(!seen.has(id),'duplicate_stage_id');
    seen.add(id);
    const begin = instant(row.begin_at);
    assert(begin >= Date.parse(window.from) && begin < Date.parse(window.until),'stage_outside_window');
    const label = [row.league?.name, row.serie?.full_name, row.serie?.slug, row.name]
      .filter(v => typeof v === 'string').join(' ').normalize('NFKC');
    if (!window.matches.test(label) || excluded.test(label)) continue;
    selected.push({id, editionId:PandaIdSchema.parse(row.serie?.id), leagueId:PandaIdSchema.parse(row.league?.id),
      beginAt:new Date(begin).toISOString()});
  }
  return selected;
}

async function page(read, url, deadline, now) {
  const started = now();
  assert(started < deadline,'watch_deadline_reached');
  const {bytes,fetchedAt,page:headers} = await read(url,deadline);
  const fetched = instant(fetchedAt);
  const finished = now();
  assert(finished < deadline && fetched < deadline,'watch_deadline_reached');
  assert(fetched >= started && fetched <= finished,'invalid_watch_fetch_clock');
  const rows = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  assert(Array.isArray(rows) && rows.length <= 100 && headers?.number === '1' && headers.size === '100' &&
    headers.total === String(rows.length) && headers.hasNext === false, 'provider_page_incomplete');
  return {rows, fetched, receipt:{url,fetchedAt,items:rows.length,sha256:sha(bytes)}};
}

const catalogueLifetime=24*60*60*1000;

function incompleteCatalogue(reason,latest) {
  return {status:'incomplete',reason,catalogueCheckedAt:latest?.report.checkedAt,
    message:'Обновите локальный каталог DreamLeague 31 командой check-dl31-catalogs.mjs.',registrationPerformed:false};
}

export async function newestCatalogue(directory,now) {
  let entries;
  try { entries=await readdir(directory,{withFileTypes:true}); }
  catch (error) { if (error.code!=='ENOENT') throw error; entries=[]; }
  let latest,conflict=false;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('dl31-catalog-')) continue;
    const path=join(directory,entry.name,'report.json');
    let bytes,report;
    try { bytes=await readFile(path); report=JSON.parse(bytes); }
    catch (error) { if (error.code==='ENOENT' || error instanceof SyntaxError) continue; throw error; }
    const checkedAt=instant(report?.checkedAt);
    if (report?.format!=='dl31-catalog-precheck-v1' || !Number.isFinite(checkedAt) || checkedAt>now) continue;
    if (!latest || checkedAt>latest.checkedAt) {
      latest={bytes,report,path,checkedAt};
      conflict=false;
    } else if (checkedAt===latest.checkedAt) {
      if (!bytes.equals(latest.bytes)) conflict=true;
      else if (path<latest.path) latest.path=path;
    }
  }
  if (!latest) return incompleteCatalogue('catalogue_missing');
  if (now-latest.checkedAt>catalogueLifetime) return incompleteCatalogue('catalogue_stale',latest);
  if (conflict) return incompleteCatalogue('catalogue_conflict',latest);
  for (const key of ['valve','opendota','editions']) {
    const source=latest.report.sources?.[key];
    if (!source || source.error || !Array.isArray(source.ids)) return {
      ...incompleteCatalogue('catalogue_incomplete',latest),source:key,
      sourceError:typeof source?.error==='string' && /^[a-z0-9_]{1,80}$/i.test(source.error) ? source.error : 'invalid_source_result'};
  }
  return latest;
}

function dl31Edition(report, now) {
  const checkedAt = instant(report.checkedAt);
  if (report.format !== 'dl31-catalog-precheck-v1' || !(checkedAt <= now && now-checkedAt <= catalogueLifetime)) return null;
  const {sources} = report;
  if (!sources || !['valve','opendota','editions'].every(key => Array.isArray(sources[key]?.ids)) ||
      !hasCatalogCandidates(sources)) return null;
  return PandaIdSchema.parse(sources.editions.ids[0]);
}

function organizerWindow(documents,now) {
  const starts = readOrganizerStarts(documents,now);
  for (const [i,start] of starts.entries()) if (start.fixtures) {
    const window = windows[i];
    assert(start.key === window.key && start.fixtures.every(fixture=>{
      const time = instant(fixture.scheduledAt);
      return time >= Date.parse(window.from) && time < Date.parse(window.until);
    }),'organizer_fixture_outside_watch_window');
  }
  const known = starts.filter(start=>Number.isFinite(start.first));
  const earliest = known.length ? Math.min(...known.map(start=>start.first)) : null;
  return {earliest,complete:known.length === windows.length,editions:known.map(({key,first,sourceSha256,reviewSha256})=>({
    key,firstScheduledAt:new Date(first).toISOString(),sourceSha256,reviewSha256,
  }))};
}

function watchDeadline(official,window) {
  return official.complete ? official.earliest : Math.min(Date.parse(window.from),official.earliest ?? Infinity);
}

async function checkOrganizerPage(directory,key,timeout,{archive,deadline}) {
  const checker=fileURLToPath(new URL('./check_h2_organizer_pages.py',import.meta.url));
  const python=process.platform==='win32' ? 'python' : 'python3';
  let stdout;
  try {
    const args=[checker,resolve(directory),'-','--edition',key];
    if (key==='fissure-2027-january') args.push('--first-card-directory',resolve(archive),
      '--capture-before',new Date(deadline).toISOString());
    ({stdout}=await promisify(execFile)(python,args,{timeout,windowsHide:true,maxBuffer:65536}));
  } catch (error) {
    if (error.code!==1 || !error.stdout) throw error;
    stdout=error.stdout;
  }
  const report=JSON.parse(stdout);
  assert(report.format==='h2-organizer-page-check-v1' && report.pages?.length===1 && report.pages[0].key===key);
  assert(['section_unchanged','section_changed','document_unchanged','document_changed','review_event_page','review_layout','review_redirect','invalid_reference','source_unavailable']
    .includes(report.pages[0].status));
  if (report.pages[0].linkedPage) {
    assert(key==='dreamleague-31' && ['previous_edition','review_event_page','source_unavailable']
      .includes(report.pages[0].linkedPage.status));
  }
  if (report.pages[0].catalogue) {
    assert(key==='fissure-2027-january' && ['no_candidate','reviewed_candidate','review_catalogue','review_layout','source_unavailable']
      .includes(report.pages[0].catalogue.status));
  }
  return report.pages[0];
}

export async function checkDl31EditionRoute(timeout,request=fetch) {
  const url='https://pro.eslgaming.com/dreamleague/season31/';
  const home='https://pro.eslgaming.com/dreamleague';
  const observation={url,status:'source_unavailable'};
  try {
    const response=await request(url,{redirect:'manual',signal:AbortSignal.timeout(Math.min(timeout,12000)),
      headers:{Accept:'text/html','User-Agent':'Dota2ProAnalytics/1.0'}});
    observation.httpStatus=response.status;
    await response.body?.cancel();
    if (response.status===200) observation.status='review_event_page';
    const location=response.headers.get('location');
    if ([301,302,303,307,308].includes(response.status) && location) {
      const target=new URL(location,url).href;
      if (target===home || target===home+'/') {
        observation.status='generic_redirect';
        observation.redirectTo=target;
      } else {
        observation.status='review_event_page';
        observation.redirectSha256=sha(target);
      }
    }
  } catch {
    // Keep an incomplete observation if the request times out or the Location is invalid.
  }
  return {...observation,checkedAt:new Date().toISOString()};
}

async function saveFissureReviewDraft(directory,card) {
  const receipt=await readArchivedCard(directory,card);
  const review={key:'fissure-2027-january',url:receipt.url,sourceSha256:receipt.sourceSha256,
    observedAt:receipt.observedAt,publication:null,editionId:null,tier1Reviewed:false,stages:[],fixtures:[]};
  const bytes=Buffer.from(JSON.stringify({format:'h2-fissure-review-draft-v1',receiptSha256:card.receiptSha256,
    catalogueDates:{start:receipt.startDate,end:receipt.endDate},review},null,2)+'\n');
  const sha256=sha(bytes);
  const path=join(directory,'fissure-review-draft-'+sha256+'.json');
  await publishArchiveBytes(path,bytes);
  return {path,sha256};
}

async function organizerPageReport(directory,documents,checkPage,now,checkEditionRoute,archive) {
  const official=organizerWindow(documents,now());
  const pages=await Promise.all(windows.map(async window=>{
    const key=window.key;
    const deadline=watchDeadline(official,window);
    const remaining=deadline-now();
    const closed={key,status:'watch_deadline_reached'};
    if (remaining<=0) return closed;
    const timeout=Math.min(25000,remaining);
    async function readCard() {
      try {
        const page=await checkPage(directory,key,timeout,{archive,deadline});
        if (!documents[key] || page.reviewedSha256!==documents[key].review.sourceSha256) {
          return {key,status:'invalid_reference'};
        }
        return page;
      } catch {
        return {key,status:'checker_unavailable'};
      }
    }
    const [page,editionRoute]=await Promise.all([
      readCard(),
      key==='dreamleague-31' && documents[key] && checkEditionRoute && now()<deadline
        ? checkEditionRoute(Math.min(timeout,deadline-now())) : undefined,
    ]);
    if (now()>=deadline) return closed;
    return editionRoute ? {...page,editionRoute} : page;
  }));
  return {format:'h2-organizer-cycle-v1',checkedAt:new Date(now()).toISOString(),pages};
}

// Discovery can run without reading the exposure registry or registering any edition.
export function watchOrganizerPublications(directory,documents,archive,now=Date.now) {
  return organizerPageReport(directory,documents,checkOrganizerPage,now,checkDl31EditionRoute,archive);
}

export async function checkH2FutureWatch({read, dl31Catalogue, loadDl31Catalogue, documents={}, now=Date.now}) {
  const started = now();
  const checkedAt = new Date(started).toISOString();
  let edition = loadDl31Catalogue ? null : dl31Edition(dl31Catalogue,started);
  const official = organizerWindow(documents,started);
  const reviews = [];
  for (const window of windows) {
    const result = {key:window.key, stages:[], slots:[], sourceReceipts:[], firstObservedStart:null,
      verifiedFirstStart:null, registrationAllowed:false};
    reviews.push(result);
    const deadline = watchDeadline(official,window);
    if (now() >= deadline) {
      result.status = deadline === official.earliest ? 'watch_deadline_reached' : 'watch_window_reached';
      continue;
    }
    try {
      const stages = await page(read,urlFor('tournaments',{'range[begin_at]':ranged(window.from,window.until)}),deadline,now);
      result.sourceReceipts.push(stages.receipt);
      result.stages = projectStages(stages.rows,window);
      if (!result.stages.length) {result.status='no_provider_stage_candidates';continue;}
      const pairs = new Set(result.stages.map(stage => stage.leagueId+'/'+stage.editionId));
      if (pairs.size !== 1) {result.status='ambiguous_provider_edition';continue;}
      const {leagueId,editionId} = result.stages[0];
      // Only a unique DL31 candidate warrants a catalogue refresh on the VPS.
      if (window.key==='dreamleague-31' && leagueId==='4125' && loadDl31Catalogue) {
        const catalogue=await loadDl31Catalogue(deadline);
        edition=dl31Edition(catalogue,now());
      }
      if (window.key === 'dreamleague-31' && (edition !== editionId || leagueId !== '4125')) {
        result.status='dl31_catalogue_crosscheck_required';
        continue;
      }
      const upcoming = await page(read,urlFor('matches',{'filter[serie_id]':editionId,
        'filter[status]':'not_started','range[scheduled_at]':ranged(window.from,window.until)}),deadline,now);
      result.sourceReceipts.push(upcoming.receipt);
      const scope = {leagueId,editionId,stages:result.stages,windowStart:window.from,windowEnd:window.until};
      result.slots=projectSchedule(upcoming.rows,scope,null,upcoming.fetched);
      result.firstObservedStart=result.slots.map(slot=>slot.scheduledAt).sort()[0]??null;
      result.status=result.slots.length ? 'provider_schedule_pending_official_crosscheck' : 'no_future_match_rows';
    } catch (error) {
      result.status='source_check_incomplete';
      const safe = new Set(['provider_page_incomplete','duplicate_stage_id','stage_outside_window','watch_deadline_reached','invalid_watch_fetch_clock']);
      result.error = safe.has(error?.message) ? error.message :
        /^HTTP_[0-9]{3}$/.test(error?.code ?? '') ? error.code : 'source_or_projection_failed';
    }
  }
  const report = {format:'h2-future-watch-v1',checkedAt,scope:'stage_catalogue_and_not_started_fixtures_only',
    dl31EditionCrosschecked:edition, reviews, targetOutcomesRequested:false,
    registrationPerformed:false, scoringPerformed:false};
  if (!official.complete) return report;
  const finished = now();
  const earliest = new Date(official.earliest).toISOString();
  const invalidate = status=>{
    for (const row of reviews) if (row.slots.length) Object.assign(row,{slots:[],firstObservedStart:null,status});
  };
  if (finished >= official.earliest) {
    invalidate('watch_deadline_reached');
  } else {
    const comparison = compareOrganizerSchedules(report,documents,finished);
    if (comparison.earliestCorroboratedStart !== earliest) {
      for (const event of comparison.editions) {
        const row=reviews.find(review=>review.key===event.key);
        row.organizerComparison={status:event.status,...(event.differences && {differences:event.differences})};
        // Keep only IDs and per-meeting digests for the checklist, never selectable slots.
        if (row.key==='fissure-2027-january' && row.slots.length) {
          row.reviewOnlyMeetingIds=row.slots.map(slot=>slot.matchId);
          row.reviewOnlyMeetingHashes=Object.fromEntries(row.slots.map(slot=>[slot.matchId,meetingDigest(slot)]));
        }
      }
      invalidate('organizer_schedule_uncorroborated');
    }
  }
  return {...report,organizerCutoff:{firstScheduledAt:earliest,editions:official.editions}};
}

export async function runH2WatchCommand(args,{read,now=Date.now,loadExclusions=readUpcomingExclusionInputs,
  loadCurrentSources=loadScreenSources,directory='.tools/h2-readiness',catalogueDirectory='.tools',
  refreshCatalogue=collectDl31Catalogue,checkPage,checkEditionRoute}) {
  const readiness=args[0]==='readiness';
  const inputs=args.slice(1);
  const autoCatalogue=readiness && (inputs.length===1 || inputs.length===3);
  if (autoCatalogue) inputs.unshift(null);
  const [cataloguePath,organizerDirectory]=readiness ? inputs : [args[0],args[2]];
  let [sharedPath,sharedSha]=inputs.slice(2);
  const output=args[1];
  assert(readiness ? (autoCatalogue || cataloguePath) && organizerDirectory && (inputs.length===2 ||
    (inputs.length===4 && sharedPath && /^[a-f0-9]{64}$/.test(sharedSha)))
    : cataloguePath && /^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'') && args.length<=3,
    'usage: check-h2-future-watch DL31_CATALOGUE_REPORT .tools/NEW_REPORT.json [ORGANIZERS] | readiness [DL31_CATALOGUE_REPORT] ORGANIZERS [SHARED_SNAPSHOT SHARED_SHA]');
  let refreshed=false;
  async function ensureCatalogue() {
    const current=await newestCatalogue(catalogueDirectory,now());
    if (refreshed || !['catalogue_missing','catalogue_stale'].includes(current.reason)) return current;
    refreshed=true;
    try { await refreshCatalogue({baseDirectory:catalogueDirectory}); }
    catch (error) {
      return {status:'incomplete',reason:'catalogue_refresh_failed',catalogueRefreshAttempted:true,
        errorCode:/^[A-Z0-9_]{1,80}$/.test(error?.code??'') ? error.code : 'collection_failed',
        message:'Не удалось получить и сохранить новый отчёт каталога DreamLeague 31.',registrationPerformed:false};
    }
    const selected=await newestCatalogue(catalogueDirectory,now());
    if (selected.status==='incomplete') return {...selected,catalogueRefreshAttempted:true};
    return selected;
  }
  let selected=autoCatalogue ? await ensureCatalogue() : null;
  if (selected?.status==='incomplete') return selected;
  const documents=organizerDirectory ? await readOrganizerDocuments(organizerDirectory) : {};
  const explicitBytes=selected ? null : await readFile(cataloguePath);
  if (readiness && !sharedPath) {
    const current=await loadCurrentSources(true);
    if (current.reason || !current.registry) return {status:'incomplete',reason:current.reason??'registry_unavailable',
      message:'Не удалось получить проверенный список исключений из общего реестра.',registrationPerformed:false};
    sharedSha=sha(current.registry);
    sharedPath=h2SourceArchivePath(sharedSha);
  }
  const exclusions=readiness ? await loadExclusions(sharedPath,sharedSha,now()) : null;
  if (selected && now()-selected.checkedAt>catalogueLifetime) {
    selected=await ensureCatalogue();
    if (selected.status==='incomplete') return selected;
  }
  const bytes=selected?.bytes??explicitBytes;
  const report={...await checkH2FutureWatch({dl31Catalogue:JSON.parse(bytes),documents,now,read}),dl31CatalogueSha256:sha(bytes)};
  const watchBytes=Buffer.from(JSON.stringify(report,null,2)+'\n');
  const digest=sha(watchBytes);
  const watchPath=readiness ? join(directory,'watch-'+digest+'.json') : output;
  const result={path:watchPath,sha256:digest,reviews:report.reviews.map(r=>({
    key:r.key,status:r.status,error:r.error,stages:r.stages.length,slots:r.slots.length,firstObservedStart:r.firstObservedStart,
    ...(r.organizerComparison && {organizerComparison:r.organizerComparison}),
  }))};
  if (!readiness) {
    await writeFile(watchPath,watchBytes,{flag:'wx'});
    return result;
  }
  const {summary}=buildReadinessSnapshot(watchBytes,documents,exclusions,now());
  const summaryBytes=Buffer.from(JSON.stringify(summary,null,2)+'\n');
  const summarySha256=sha(summaryBytes);
  const summaryPath=join(directory,'summary-'+summarySha256+'.json');
  await mkdir(directory,{recursive:true});
  await publishArchiveBytes(watchPath,watchBytes);
  await publishArchiveBytes(summaryPath,summaryBytes);
  let organizerPages;
  if (checkPage) {
    const observation=await organizerPageReport(organizerDirectory,documents,checkPage,now,checkEditionRoute,join(directory,'first-cards'));
    for (const card of observation.pages.find(page=>page.key==='fissure-2027-january')?.catalogue?.firstCards ?? []) {
      if (card.status==='archived') {
        try {card.reviewDraft=await saveFissureReviewDraft(directory,card);}
        catch {card.reviewDraft={status:'draft_unavailable'};}
      }
    }
    if (observation.pages.some(p=>p.catalogue?.firstCards?.some(c=>c.status==='archived'))) {
      try {
        const digest=await archiveFissureLinks(organizerDirectory,directory,summary.reviewFileSha256['fissure-2027-january']);
        if (digest) {
          observation.linkReviewSha256=digest;
          observation.linkCheckedAt=new Date(now()).toISOString();
        }
      } catch {observation.linkReviewInvalid=true;}
    }
    const evidence=Buffer.from(JSON.stringify({...observation,summarySha256},null,2)+'\n');
    const sha256=sha(evidence);
    const path=join(directory,'organizers-'+sha256+'.json');
    await publishArchiveBytes(path,evidence);
    organizerPages={path,sha256,pages:observation.pages.map(({key,status,linkedPage,editionRoute,catalogue})=>({
      ...(catalogue && {catalogueStatus:catalogue.status}),
      ...(catalogue?.firstCards?.length && {firstCards:catalogue.firstCards}),
      key,status,...(linkedPage && {linkedPageStatus:linkedPage.status}),...(editionRoute && {editionRouteStatus:editionRoute.status}),
    }))};
    if (organizerPages.pages.some(p=>p.firstCards?.some(c=>c.status==='archived'))) {
      try {organizerPages.linkDraft=await prepareCardLinks(directory,sha256);}
      catch {organizerPages.linkDraft={status:'draft_unavailable'};}
    }
  }
  const reviews=result.reviews.map(row=>{
    const {status,differences}=summary.editions.find(edition=>edition.schedule.key===row.key).schedule;
    return {...row,organizerStatus:status,...(!row.organizerComparison && differences?.length &&
      {organizerComparison:{status,differences}})};
  });
  return {...result,reviews,summaryPath,summarySha256,registryPath:sharedPath,registrySha256:sharedSha,
    ...(organizerPages && {organizerPages}),
    ...(selected ? {cataloguePath:selected.path,catalogueRefreshAttempted:refreshed,catalogueCheckedAt:selected.report.checkedAt,catalogueSha256:sha(bytes),
      catalogueValidThrough:new Date(selected.checkedAt+catalogueLifetime).toISOString()} : {}),
    status:summary.status,remaining:summary.remaining,mapBudget:summary.mapBudget};
}

async function runLocalH2Watch(args,options) {
  const url = new URL(process.env.DATABASE_URL);
  const token=process.env.PANDASCORE_API_TOKEN?.trim();
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname) && token,'local quota DB and PandaScore token required');
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const repository=new PandaScoreQuotaRepository(db);
    const budget=new DurablePandaScoreBudget(repository);
    const watch=()=>runH2WatchCommand(args,{
      ...options,
      read:(url,deadline)=>requestSource(url,(target,options)=>{
        const remaining = deadline-Date.now();
        assert(remaining > 0,'watch_deadline_reached');
        return fetch(target,{...options,signal:AbortSignal.any([options.signal,AbortSignal.timeout(Math.min(25000,remaining))])});
      },{Authorization:'Bearer '+token},budget)});
    return await repository.withH2ScheduleSlot(watch);
  } finally {await db.destroy();}
}

function watchExitCode(result) {
  if (result.status==='busy' || result.status==='cooldown') return 0;
  if (result.status==='incomplete') return 2;
  return result.reviews.some(row=>row.status==='source_check_incomplete') ? 1 : 0;
}

export async function runH2ScheduleCycle(organizers,runWatch=runLocalH2Watch) {
  try {
    const report=await runWatch(['readiness',organizers],{checkPage:checkOrganizerPage,checkEditionRoute:checkDl31EditionRoute});
    const exitCode=watchExitCode(report);
    if (exitCode===1) return {exitCode,report:{...report,status:'source_check_incomplete',readinessStatus:report.status}};
    const pages=report.organizerPages?.pages ?? [];
    if (report.organizerPages?.linkDraft?.status==='draft_unavailable' ||
      pages.some(row=>['invalid_reference','source_unavailable','checker_unavailable'].includes(row.status)
      || row.linkedPageStatus==='source_unavailable' || row.editionRouteStatus==='source_unavailable' || row.catalogueStatus==='source_unavailable'
      || row.firstCards?.some(card=>card.status==='capture_incomplete' || card.reviewDraft?.status==='draft_unavailable'))) {
      return {exitCode:1,report:{...report,status:'organizer_check_incomplete',readinessStatus:report.status}};
    }
    if (pages.some(row=>['section_changed','document_changed','review_event_page','review_layout','review_redirect'].includes(row.status)
      || row.linkedPageStatus==='review_event_page' || row.editionRouteStatus==='review_event_page'
      || (row.status!=='watch_deadline_reached' && ['review_catalogue','review_layout'].includes(row.catalogueStatus)))) {
      return {exitCode,report:{...report,status:'organizer_review_required',readinessStatus:report.status}};
    }
    if (pages.some(row=>row.status==='watch_deadline_reached')) {
      return {exitCode,report:{...report,status:'organizer_window_closed',readinessStatus:report.status}};
    }
    if (report.status==='schedule_unconfirmed' && report.reviews.length===windows.length && report.reviews.every(row=>{
      if (['no_provider_stage_candidates','no_future_match_rows'].includes(row.status)) return true;
      return row.status==='provider_schedule_pending_official_crosscheck' &&
        ['dates_only','partial','schedule_matches','times_match_teams_pending'].includes(row.organizerStatus);
    })) {
      return {exitCode,report:{...report,status:'awaiting_publication',readinessStatus:report.status}};
    }
    return {exitCode,report};
  } catch (error) {
    const reason=typeof error?.code==='string' && /^[A-Z0-9_]{1,60}$/.test(error.code) ? error.code : 'watch_failed';
    return {exitCode:1,report:{status:'h2_check_failed',reason}};
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result=await runLocalH2Watch(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode=watchExitCode(result);
}
