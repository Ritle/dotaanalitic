import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {cp,mkdir,mkdtemp,readFile,readdir,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkDl31EditionRoute,checkH2FutureWatch,runH2WatchCommand,runH2ScheduleCycle} from '../../tools/research/check-h2-future-watch.mjs';
import {organizerScheduleFixture} from '../fixtures/h2-organizer-schedules.mjs';
import {prepareCardLinks} from '../../tools/research/prepare-h2-card-links.mjs';
import {readOrganizerDocuments,readOrganizerStarts} from '../../tools/research/compare-h2-organizer-schedules.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {h2SourceArchivePath} from '../../tools/research/h2-screen-sources.mjs';
import {buildReadinessSnapshot} from '../../tools/research/summarize-h2-joint-readiness.mjs';
import {rehearseReviewedSchedules} from '../../tools/research/rehearse-h2-joint-registration.mjs';

const now = () => Date.parse('2026-12-11T00:00:00Z');
const received = (rows, extra={}) => ({
  bytes:Buffer.from(JSON.stringify(rows)), fetchedAt:new Date(now()).toISOString(),
  page:{number:'1',size:'100',total:String(rows.length),hasNext:false,...extra},
});
const catalogue = (ids=[]) => ({format:'dl31-catalog-precheck-v1',checkedAt:new Date(now()).toISOString(),
  sources:{valve:{ids:ids.length?['701']:[]},opendota:{ids:ids.length?['701']:[]},editions:{ids}}});
const stage = ({name='Group A', edition='FISSURE next event', league=33, series=35, id=36,
  at='2027-01-09T05:00:00Z'}={}) => ({
  id,name,begin_at:at,league:{id:league,name:edition},serie:{id:series,full_name:edition},
});
const fixture = (status='not_started') => ({id:37,league_id:33,serie_id:35,tournament_id:36,
  status,videogame:{slug:'dota-2'},scheduled_at:'2027-01-09T08:00:00Z',number_of_games:3,opponents:[],
  winning_team_id:null,results:[{score:0}]});

test('empty stage pages do not trigger match requests',async()=>{
  const requested=[];
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(),read:async value=>{
    requested.push(new URL(value).pathname);return received([]);
  }});
  assert.deepEqual(requested,['/dota2/tournaments','/dota2/tournaments']);
  assert(report.reviews.every(r=>r.status==='no_provider_stage_candidates' && !r.registrationAllowed));
  assert.equal(report.targetOutcomesRequested,false);
});

test('schedule collector distinguishes a successful empty poll, a partial provider failure and unavailable inputs',async t=>{
  const root=await mkdtemp(join(tmpdir(),'h2-feed-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory=join(root,'dl31-catalog-fixture');
  await mkdir(directory);
  await writeFile(join(directory,'report.json'),JSON.stringify(catalogue()));
  const options={directory:join(root,'reports'),catalogueDirectory:root,now,read:async()=>received([]),
    loadCurrentSources:async()=>({registry:Buffer.from('{}')}),
    loadExclusions:async()=>({inventories:[{pandaScoreMeetingIds:[]}]})};
  const cycle=()=>runH2ScheduleCycle(root,args=>runH2WatchCommand(args,options));
  const waiting=await cycle();
  assert.equal(waiting.exitCode,0);
  assert.equal(waiting.report.status,'awaiting_publication');
  assert.equal(JSON.parse(await readFile(waiting.report.summaryPath)).status,'schedule_unconfirmed');
  const withOnePublished={status:'schedule_unconfirmed',reviews:[
    {key:'fissure-2027-january',status:'provider_schedule_pending_official_crosscheck',organizerStatus:'schedule_matches'},
    {key:'dreamleague-31',status:'provider_schedule_pending_official_crosscheck',organizerStatus:'dates_only'}]};
  assert.equal((await runH2ScheduleCycle(root,async()=>withOnePublished)).report.status,'awaiting_publication');
  withOnePublished.reviews[1].organizerStatus='schedule_disagrees';
  assert.deepEqual(await runH2ScheduleCycle(root,async()=>withOnePublished),{exitCode:0,report:withOnePublished});
  options.read=async url=>{
    if (new URL(url).searchParams.get('range[begin_at]').startsWith('2027-01-19')) {
      throw Object.assign(new Error('synthetic provider failure'),{code:'HTTP_503'});
    }
    return received([]);
  };
  const failed=await cycle();
  assert.equal(failed.exitCode,1);
  assert.equal(failed.report.status,'source_check_incomplete');
  assert.equal(failed.report.readinessStatus,'schedule_unconfirmed');
  assert.deepEqual(failed.report.reviews.map(row=>[row.key,row.error]),[
    ['fissure-2027-january',undefined],['dreamleague-31','HTTP_503']]);
  options.loadCurrentSources=async()=>({reason:'registry_unavailable'});
  const missing=await cycle();
  assert.equal(missing.exitCode,2);
  assert.equal(missing.report.reason,'registry_unavailable');
  const thrown=await runH2ScheduleCycle(root,async()=>{throw new Error('private input');});
  assert.deepEqual(thrown,{exitCode:1,report:{status:'h2_check_failed',reason:'watch_failed'}});
});

test('automatic readiness selects by observation time, accepts the 24h boundary and reports when to refresh',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'h2-catalogue-selection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const args=['readiness',root], start=now();
  let timestamp=start, registryReads=0, providerReads=0, refreshes=0;
  const options={directory:join(root,'ready'),catalogueDirectory:root,now:()=>timestamp,
    refreshCatalogue:async()=>{refreshes++;},
    loadCurrentSources:async()=>{registryReads++;return {registry:Buffer.from('{}')};},
    loadExclusions:async()=>({inventories:[{pandaScoreMeetingIds:[]}]}),
    read:async()=>{providerReads++;return {...received([]),fetchedAt:new Date(timestamp).toISOString()};}};
  async function save(suffix,age,overrides={}) {
    const directory=join(root,'dl31-catalog-'+suffix);
    await mkdir(directory,{recursive:true});
    const bytes=JSON.stringify({...catalogue(),checkedAt:new Date(start-age).toISOString(),...overrides});
    const path=join(directory,'report.json');
    await writeFile(path,bytes);
    return {path,digest:sha(bytes)};
  }
  await save('future',-3600000);
  assert.equal((await runH2WatchCommand(args,options)).reason,'catalogue_missing');
  await save('old',86400001);
  assert.equal((await runH2WatchCommand(args,options)).reason,'catalogue_stale');
  assert.equal(refreshes,2);
  assert.equal(registryReads,0);
  assert.equal(providerReads,0);
  const latest=await save('valid',86400000);
  await save('written-afterwards',86401000);
  const ready=await runH2WatchCommand(args,options);
  assert.equal(ready.catalogueRefreshAttempted,false);
  assert.equal(ready.cataloguePath,latest.path);
  assert.equal(ready.catalogueValidThrough,new Date(start).toISOString());
  assert.equal(ready.catalogueSha256,latest.digest);
  assert.equal(JSON.parse(await readFile(ready.path)).dl31CatalogueSha256,latest.digest);
  assert.equal(registryReads,1);
  assert.equal(providerReads,2);
  timestamp++;
  assert.equal((await runH2WatchCommand(args,options)).reason,'catalogue_stale');
  await save('recent-error',2000,{sources:{...catalogue().sources,valve:{error:'HTTP_503'}}});
  assert.equal((await runH2WatchCommand(args,options)).reason,'catalogue_incomplete');
  await save('recent-success',2000);
  assert.equal((await runH2WatchCommand(args,options)).reason,'catalogue_conflict');
  assert.equal(registryReads,1);
  assert.equal(providerReads,2);
  const newer=await save('newer',1000);
  const pinned=await runH2WatchCommand([...args,'shared.json',sha('shared')],options);
  assert.equal(pinned.cataloguePath,newer.path);
  assert.equal(registryReads,1);
  assert.equal(refreshes,3);
});

test('one refresh supplies missing and expired catalogues before polling schedules',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'h2-catalogue-refresh-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const args=['readiness',root],day=86400000;
  let time=now(),attempts=0,polls=0,registryReads=0,failSource=false;
  const options={directory:join(root,'ready'),catalogueDirectory:root,now:()=>time,
    loadCurrentSources:async()=>{registryReads++;return {registry:Buffer.from('{}')};},
    loadExclusions:async()=>({inventories:[{pandaScoreMeetingIds:[]}]}),
    read:async()=>{polls++;return {...received([]),fetchedAt:new Date(time).toISOString()};},
    refreshCatalogue:async({baseDirectory})=>{
      const directory=join(baseDirectory,'dl31-catalog-'+(++attempts));
      await mkdir(directory);
      const report={...catalogue(),checkedAt:new Date(time).toISOString()};
      if (failSource) report.sources.editions={error:'HTTP_429'};
      await writeFile(join(directory,'report.json'),JSON.stringify(report));
    }};
  const first=await runH2WatchCommand(args,options);
  assert.equal(first.status,'schedule_unconfirmed');
  assert.equal(first.catalogueRefreshAttempted,true);
  assert.equal(attempts,1);
  const fresh=await runH2WatchCommand(args,options);
  assert.equal(fresh.catalogueRefreshAttempted,false);
  assert.equal(fresh.catalogueSha256,first.catalogueSha256);
  assert.equal(attempts,1);
  time+=day+1;
  const updated=await runH2WatchCommand(args,options);
  assert.equal(updated.catalogueRefreshAttempted,true);
  assert.notEqual(updated.catalogueSha256,first.catalogueSha256);
  assert.equal(attempts,2);
  time+=day+1;
  failSource=true;
  const partial=await runH2WatchCommand(args,options);
  assert.equal(partial.reason,'catalogue_incomplete');
  assert.equal(partial.sourceError,'HTTP_429');
  assert.equal(partial.catalogueRefreshAttempted,true);
  assert.equal(attempts,3);
  assert.equal((await runH2WatchCommand(args,options)).reason,'catalogue_incomplete');
  assert.equal(attempts,3);
  assert.equal(registryReads,3);
  assert.equal(polls,6);
  time+=day+1;
  const failed=await runH2WatchCommand(args,{...options,refreshCatalogue:async()=>{throw new Error('test failure');}});
  assert.equal(failed.reason,'catalogue_refresh_failed');
  assert.equal(failed.errorCode,'collection_failed');
  assert.equal(failed.catalogueRefreshAttempted,true);
  assert.equal(polls,6);
  failSource=false;
  const recovered=await runH2WatchCommand(args,options);
  time+=day;
  const crossed=await runH2WatchCommand(args,{...options,loadCurrentSources:async()=>{
    time++;
    return {registry:Buffer.from('{}')};
  }});
  assert.equal(crossed.catalogueRefreshAttempted,true);
  assert.notEqual(crossed.catalogueSha256,recovered.catalogueSha256);
  assert.equal(attempts,5);
});

test('FISSURE only reads not-started fixtures and does not promote provider clocks to verified starts',async()=>{
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(),read:async value=>{
    const url=new URL(value);
    if(url.pathname.endsWith('/tournaments')) return received(
      url.searchParams.get('range[begin_at]').startsWith('2027-01-08')?[stage(),stage({name:'Open Qualifier',id:38})]:[]);
    assert.equal(url.pathname,'/dota2/matches');
    assert.equal(url.searchParams.get('filter[status]'),'not_started');
    assert.equal(url.searchParams.get('filter[serie_id]'),'35');
    return received([fixture()]);
  }});
  assert.equal(report.reviews[0].status,'provider_schedule_pending_official_crosscheck');
  assert.equal(report.reviews[0].firstObservedStart,'2027-01-09T08:00:00.000Z');
  assert.equal(report.reviews[0].verifiedFirstStart,null);
  assert.equal(report.reviews[0].stages.length,1);
  assert(!('results' in report.reviews[0].slots[0]));
  assert.equal(report.registrationPerformed,false);
});

test('uncorroborated DL31 editions and ambiguous FISSURE editions do not trigger match requests',async()=>{
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(['201']),read:async value=>{
    const url=new URL(value);
    assert.equal(url.pathname,'/dota2/tournaments');
    return received(url.searchParams.get('range[begin_at]').startsWith('2027-01-08')
      ? [stage(),stage({id:40,series:41})]
      : [stage({edition:'DreamLeague Season 31',league:4125,series:202,id:42,at:'2027-01-20T05:00:00Z'})]);
  }});
  assert.deepEqual(report.reviews.map(r=>r.status),['ambiguous_provider_edition','dl31_catalogue_crosscheck_required']);
});

test('incomplete pages, started fixtures, and reached windows cannot become ready',async()=>{
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(),read:async value=>{
    const url=new URL(value);
    if(url.pathname.endsWith('/matches'))return received([fixture('running')]);
    return url.searchParams.get('range[begin_at]').startsWith('2027-01-08')
      ?received([stage()]):received([],{total:'101',hasNext:true});
  }});
  assert(report.reviews.every(r=>r.status==='source_check_incomplete' && r.slots.length===0));
  assert.equal(report.reviews[1].error,'provider_page_incomplete');
  const past=await checkH2FutureWatch({now:()=>Date.parse('2027-01-20T00:00:00Z'),dl31Catalogue:catalogue(),
    read:async()=>assert.fail('never query a reached window')});
  assert(past.reviews.every(r=>r.status==='watch_window_reached'));
});

test('DL31 reads a provider schedule only with a fresh matching main-event catalogue',async()=>{
  const dl31Stage=stage({edition:'DreamLeague: Season 31',league:4125,series:201,id:42,at:'2027-01-20T05:00:00Z'});
  const read=async value=>{
    const url=new URL(value);
    if(url.pathname.endsWith('/tournaments'))return received(
      url.searchParams.get('range[begin_at]').startsWith('2027-01-19')?[dl31Stage]:[]);
    assert.equal(url.searchParams.get('filter[status]'),'not_started');
    assert.equal(url.searchParams.get('filter[serie_id]'),'201');
    return received([{...fixture(),league_id:4125,serie_id:201,tournament_id:42,scheduled_at:'2027-01-20T06:00:00Z'}]);
  };
  const ready=await checkH2FutureWatch({now,dl31Catalogue:catalogue(['201']),read});
  assert.equal(ready.reviews[1].slots.length,1);
  assert.equal(ready.reviews[1].firstObservedStart,'2027-01-20T06:00:00.000Z');
  assert.equal(ready.reviews[1].verifiedFirstStart,null);
  const stale=await checkH2FutureWatch({now,dl31Catalogue:{...catalogue(['201']),checkedAt:'2026-12-09T23:59:59Z'},read});
  assert.equal(stale.reviews[1].slots.length,0);
  assert.equal(stale.reviews[1].status,'dl31_catalogue_crosscheck_required');
});

function organizerWindowFixture(at='2027-01-08T10:00:00Z',formats) {
  const {watch,documents} = organizerScheduleFixture(formats);
  const start = Date.parse(at);
  const dl31Catalogue = {...catalogue(['22']),checkedAt:new Date(start).toISOString()};
  let timestamp = start;
  const calls = [];
  const response = (rows, extra={})=>({...received(rows,extra),fetchedAt:new Date(timestamp).toISOString()});
  const read = async (value,deadline)=>{
    const url = new URL(value);
    calls.push({url,deadline});
    if (url.pathname.endsWith('/tournaments')) {
      const fissure = url.searchParams.get('range[begin_at]').startsWith('2027-01-08');
      const edition = watch.reviews[fissure ? 0 : 1];
      return response(edition.stages.map(row=>stage({id:row.id,series:row.editionId,league:row.leagueId,
        edition:fissure ? 'FISSURE next event' : 'DreamLeague Season 31',
        at:fissure ? '2027-01-09T05:00:00Z' : '2027-01-20T05:00:00Z'})));
    }
    assert.equal(url.searchParams.get('filter[status]'),'not_started');
    const editionId = url.searchParams.get('filter[serie_id]');
    const edition = watch.reviews[editionId === '11' ? 0 : 1];
    return response(edition.slots.map(slot=>({...fixture(),id:slot.matchId,serie_id:editionId,number_of_games:slot.bestOf,
      league_id:edition.stages[0].leagueId,tournament_id:slot.stageId,scheduled_at:slot.scheduledAt,
      opponents:slot.teamIds.map(id=>({type:'Team',opponent:{id}}))})));
  };
  return {watch,documents,dl31Catalogue,calls,read,now:()=>timestamp,setTime:value=>{timestamp=Date.parse(value);}};
}

test('DL31 route checks only the first HTTP response and distinguishes the generic redirect from a publication signal',async()=>{
  for (const [status,location,expected] of [
    [301,'https://pro.eslgaming.com/dreamleague','generic_redirect'],[302,'/dreamleague/','generic_redirect'],
    [307,'https://another.example/dreamleague','review_event_page'],[301,'/dreamleague/events/31','review_event_page'],
    [200,null,'review_event_page'],[301,null,'source_unavailable'],[429,null,'source_unavailable'],[503,null,'source_unavailable'],
  ]) {
    let calls=0,cancels=0;
    const result=await checkDl31EditionRoute(5000,async(url,options)=>{
      calls++;
      assert.equal(url,'https://pro.eslgaming.com/dreamleague/season31/');
      assert.equal(options.redirect,'manual');
      return {status,headers:new Headers(location ? {location} : {}),body:{cancel:async()=>{cancels++;}}};
    });
    assert.equal(result.status,expected);
    assert.equal(result.httpStatus,status);
    assert.equal(calls,1);
    assert.equal(cancels,1);
  }
  assert.equal((await checkDl31EditionRoute(50,async()=>{throw Error('offline');})).status,'source_unavailable');
});

test('periodic readiness reports changed, unavailable and late organizer observations independently of provider evidence',async t=>{
  const root=await mkdtemp(join(tmpdir(),'h2-cycle-pages-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const input=organizerWindowFixture('2027-01-09T11:59:59.999Z');
  const catalogue=join(root,'catalogue.json');
  await writeFile(catalogue,JSON.stringify(input.dl31Catalogue));
  for (const [key,doc] of Object.entries(input.documents)) {
    await writeFile(join(root,key+'.review.json'),JSON.stringify(doc.review));
    await writeFile(join(root,key+'.source'),doc.bytes);
  }
  const run=(checkPage,checkEditionRoute)=>runH2ScheduleCycle(root,()=>runH2WatchCommand(['readiness',catalogue,root],{
    directory:join(root,'results'),read:input.read,now:input.now,checkPage,checkEditionRoute,
    loadCurrentSources:async()=>({registry:Buffer.from('{}')}),
    loadExclusions:async()=>({inventories:[{pandaScoreMeetingIds:[]}]}),
  }));
  const row=(key,status)=>({key,status,reviewedSha256:input.documents[key].review.sourceSha256});
  const changed=await run(async(directory,key,timeout)=>{
    assert.equal(directory,root);
    assert.equal(timeout,1);
    return row(key,key==='dreamleague-31'?'section_changed':'section_unchanged');
  });
  assert.equal(changed.exitCode,0);
  assert.equal(changed.report.status,'organizer_review_required');
  assert.equal(changed.report.readinessStatus,'planned_capacity_possible');
  const archived=await readFile(changed.report.organizerPages.path);
  assert.equal(sha(archived),changed.report.organizerPages.sha256);
  assert.equal(JSON.parse(archived).summarySha256,changed.report.summarySha256);
  assert.deepEqual(changed.report.organizerPages.pages.map(r=>r.status),['section_unchanged','section_changed']);
  for (const [status,expected,code] of [['previous_edition','planned_capacity_possible',0],
    ['review_event_page','organizer_review_required',0],['source_unavailable','organizer_check_incomplete',1]]) {
    const linked=await run(async(_dir,key)=>({...row(key,'section_unchanged'),
      ...(key==='dreamleague-31' && {linkedPage:{status}})}));
    assert.equal(linked.report.organizerPages.pages[1].linkedPageStatus,status);
    assert.equal(linked.report.status,expected);
    assert.equal(linked.exitCode,code);
  }
  const failed=await run(async(_dir,key)=>row(key,key==='dreamleague-31'?'source_unavailable':'section_changed'));
  assert.equal(failed.exitCode,1);
  assert.equal(failed.report.status,'organizer_check_incomplete');
  assert.equal(failed.report.summarySha256,changed.report.summarySha256);
  assert.deepEqual(failed.report.organizerPages.pages.map(r=>r.status),['section_changed','source_unavailable']);
  const missingPython=await run(async()=>{throw Error('interpreter missing');});
  assert.equal(missingPython.exitCode,1);
  assert(missingPython.report.organizerPages.pages.every(r=>r.status==='checker_unavailable'));
  const captureFailure=await run(async(_dir,key)=>({...row(key,'section_unchanged'),
    ...(key==='fissure-2027-january' && {catalogue:{status:'review_catalogue',firstCards:[{status:'capture_incomplete'}]}})}));
  assert.equal(captureFailure.exitCode,1);
  assert.equal(captureFailure.report.status,'organizer_check_incomplete');
  const closedCard=await run(async(_dir,key)=>key==='fissure-2027-january'
    ? {...row(key,'watch_deadline_reached'),catalogue:{status:'review_catalogue',firstCards:[{status:'window_closed'}]}}
    : row(key,'section_unchanged'));
  assert.equal(closedCard.exitCode,0);
  assert.equal(closedCard.report.status,'organizer_window_closed');
  for (const [status,expected,code] of [['no_candidate','planned_capacity_possible',0],['review_layout','organizer_review_required',0],
    ['review_catalogue','organizer_review_required',0],['source_unavailable','organizer_check_incomplete',1]]) {
    const catalogue=await run(async(_dir,key)=>({...row(key,'section_unchanged'),
      ...(key==='fissure-2027-january' && {catalogue:{status}})}));
    assert.equal(catalogue.report.organizerPages.pages[0].catalogueStatus,status);
    assert.equal(catalogue.report.status,expected);
    assert.equal(catalogue.exitCode,code);
  }
  for (const [status,expected,code] of [['generic_redirect','planned_capacity_possible',0],
    ['review_event_page','organizer_review_required',0],['source_unavailable','organizer_check_incomplete',1]]) {
    let calls=0;
    const direct=await run(async(_dir,key)=>row(key,'section_unchanged'),async()=>{calls++;return {status};});
    assert.equal(calls,1);
    assert.equal(direct.report.organizerPages.pages[0].editionRouteStatus,undefined);
    assert.equal(direct.report.organizerPages.pages[1].editionRouteStatus,status);
    assert.equal(direct.report.status,expected);
    assert.equal(direct.exitCode,code);
  }
  const withoutCard=await run(async()=>{throw Error('offline');},async()=>({status:'review_event_page'}));
  assert.equal(withoutCard.exitCode,1);
  assert.deepEqual(withoutCard.report.organizerPages.pages[1],{key:'dreamleague-31',status:'checker_unavailable',
    editionRouteStatus:'review_event_page'});
  const evidence=JSON.parse(await readFile(withoutCard.report.organizerPages.path));
  assert.equal(evidence.pages[1].editionRoute.status,'review_event_page');
  let requests=0;
  const late=await run(async(_dir,key)=>{
    requests++;
    input.setTime('2027-01-09T12:00:00Z');
    return row(key,'section_changed');
  },async()=>assert.fail('edition route requested after cutoff'));
  assert.equal(requests,1);
  assert.equal(late.report.status,'organizer_window_closed');
  assert(late.report.organizerPages.pages.every(r=>r.status==='watch_deadline_reached'));
});

test('synthetic FISSURE catalogue card proceeds from dates to reviewed fixtures and preserves provider disagreements',async t=>{
  const root=await mkdtemp(join(tmpdir(),'h2-synthetic-publication-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const input=organizerWindowFixture('2027-01-07T22:00:00Z');
  const key='fissure-2027-january', card='https://fissure.pro/events/synthetic-january';
  const announce='https://fissure.pro/news/announcing-our-dota-2-tournament-dates-for-2027';
  const {documents}=input, full=structuredClone(documents[key].review);
  const catalogue=join(root,'dl31.json');
  await writeFile(catalogue,JSON.stringify(input.dl31Catalogue));
  const publication='<html><main>Synthetic fixture list: '+JSON.stringify(full.fixtures)+'</main></html>';
  const datesOnly='<html><main>Synthetic dates: January 9 to 17</main></html>';
  const bodies={
    [announce]:'<div class="News_body__test">Dota 2 tournament dates for 2027</div>',
    [card]:datesOnly,
    'https://fissure.pro/events':'<script id="__NEXT_DATA__">'+JSON.stringify({page:'/events',props:{pageProps:{
      liveUpcomingEvents:[{discipline:'dota',slug:'synthetic-january',startDate:'2027-01-09',endDate:'2027-01-17'}],
    }}})+'</script>',
  };
  async function saveReview(edition,review,body) {
    await writeFile(join(root,edition+'.source'),body);
    await writeFile(join(root,edition+'.review.json'),JSON.stringify({...review,sourceSha256:sha(body)}));
  }
  const dl=documents['dreamleague-31'];
  await saveReview('dreamleague-31',dl.review,dl.bytes);
  await saveReview(key,{...full,url:announce,publication:'dates_only',fixtures:[],stages:[],editionId:null},bodies[announce]);
  function checkPage(dir,edition,timeout,{archive,deadline}) {
    if (edition!==key) return {key:edition,status:'section_unchanged',reviewedSha256:dl.review.sourceSha256};
    const script=[
      'import sys,json','from pathlib import Path',"sys.path.insert(0,'tools/research')",
      'from check_h2_organizer_pages import compare_pages',
      'from datetime import datetime,timezone','pages=json.load(sys.stdin)',
      'clock=lambda ms: datetime.fromtimestamp(int(ms)/1000,timezone.utc)',
      'r=compare_pages(Path(sys.argv[1]),lambda url: pages[url].encode(), keys=[sys.argv[2]], archive=Path(sys.argv[3]), deadline=clock(sys.argv[4]), now=lambda:clock(sys.argv[5]))',
      "print(json.dumps(r['pages'][0]))",
    ].join('\n');
    return JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-c',script,dir,edition,archive,String(deadline),String(input.now())],
      {input:JSON.stringify(bodies),encoding:'utf8',windowsHide:true,timeout:10000}));
  }
  const cycle=async(expectedCode=0)=>{
    const result=await runH2ScheduleCycle(root,()=>runH2WatchCommand(['readiness',catalogue,root],{
      read:input.read,now:input.now,directory:join(root,'reports'),checkPage,
      loadCurrentSources:async()=>({registry:Buffer.from('{}')}),
      loadExclusions:async()=>({inventories:[{pandaScoreMeetingIds:[]}]}),
    }));
    assert.equal(result.exitCode,expectedCode,JSON.stringify(result.report));
    const watch=JSON.parse(await readFile(result.report.path));
    assert.equal(watch.registrationPerformed,false);
    assert.equal(watch.targetOutcomesRequested,false);
    return result.report;
  };
  const found=await cycle();
  assert.equal(found.status,'organizer_review_required');
  const archived=JSON.parse(await readFile(found.organizerPages.path));
  assert.equal(archived.pages[0].catalogue.candidates[0].url,card);
  const first=found.organizerPages.pages[0].firstCards[0];
  assert.equal(first.status,'archived');
  const reports=join(root,'reports');
  const pendingIds=input.watch.reviews[0].slots.map(s=>s.matchId).sort();
  await t.test('automatic draft separates all FISSURE IDs from the unreviewed document',async()=>{
    const links=found.organizerPages.linkDraft;
    assert.equal(links.status,'explicit_links_required');
    assert.equal(links.cards,1);
    assert.equal(pendingIds.length,13);
    assert.deepEqual(links.needsExplicitLink,pendingIds);
    const bytes=await readFile(links.path);
    assert.equal(sha(bytes),links.sha256);
    const d=JSON.parse(bytes);
    assert.equal(d.watchSha256,found.sha256);
    assert.equal(d.summarySha256,found.summarySha256);
    assert.equal(d.cycleSha256,found.organizerPages.sha256);
    assert.equal(d.providerChecklist.editionId,'11');
    assert.deepEqual(d.providerChecklist.needsExplicitLink,pendingIds);
    assert.equal(d.providerChecklist.references.length,13);
    assert(d.providerChecklist.references.every(s=>s.editionId==='11' && s.stageId==='111'));
    assert.equal(d.cards[0].receiptSha256,first.receiptSha256);
    assert.deepEqual(d.cards[0].document,{url:card,sourceSha256:sha(datesOnly),observedAt:first.observedAt,
      publishedAt:null,recordedAt:null,round:null,fixtures:[]});
    for (const flag of ['registrationPerformed','collectionAllowed','scoringAllowed','activationAllowed',
      'identityIndependentlyVerified']) assert.equal(d[flag],false);
    const calls=input.calls.length;
    const runs=await Promise.all([1,2].map(()=>prepareCardLinks(reports,found.organizerPages.sha256)));
    assert.deepEqual(runs,[links,links]);
    assert.equal(input.calls.length,calls);
  });
  assert.equal(first.sourceSha256,sha(datesOnly));
  assert.equal(Date.parse(first.observedAt),input.now());
  assert.equal(await readFile(first.sourcePath,'utf8'),datesOnly);
  assert.equal(sha(await readFile(first.receiptPath)),first.receiptSha256);
  const draftBytes=await readFile(first.reviewDraft.path);
  assert.equal(sha(draftBytes),first.reviewDraft.sha256);
  const draft=JSON.parse(draftBytes);
  assert.deepEqual(draft.catalogueDates,{start:'2027-01-09',end:'2027-01-17'});
  assert.equal(draft.receiptSha256,first.receiptSha256);
  assert.deepEqual(draft.review,{key,url:card,sourceSha256:first.sourceSha256,observedAt:first.observedAt,
    publication:null,editionId:null,tier1Reviewed:false,stages:[],fixtures:[]});
  const draftDocuments=await readOrganizerDocuments(join(root,'reports'));
  assert.deepEqual(draftDocuments,{});
  assert.throws(()=>readOrganizerStarts({[key]:{bytes:Buffer.from(publication),review:draft.review}},input.now()));
  await writeFile(first.reviewDraft.path,'damaged');
  const damaged=await cycle(1);
  assert.equal(damaged.status,'organizer_check_incomplete');
  assert.equal(damaged.organizerPages.pages[0].firstCards[0].reviewDraft.status,'draft_unavailable');
  assert.equal(await readFile(first.reviewDraft.path,'utf8'),'damaged');
  await writeFile(first.reviewDraft.path,draftBytes);
  input.setTime('2027-01-07T22:05:00Z');
  bodies[card]=publication;
  const published=await cycle();
  assert.equal(published.status,'organizer_review_required');
  const second=published.organizerPages.pages[0].firstCards[0];
  assert.equal(second.sourceSha256,sha(publication));
  assert.equal(Date.parse(second.observedAt),input.now());
  assert.notEqual(second.observedAt,first.observedAt);
  assert.equal(second.firstVersion.receiptSha256,first.receiptSha256);
  await t.test('offline replay of a copied revision verifies local files and leaves old drafts intact',async()=>{
    const copy=join(root,'relocated');
    await cp(reports,copy,{recursive:true});
    const pin=published.organizerPages.sha256;
    const offline=()=>prepareCardLinks(copy,pin);
    const links=await offline();
    assert.equal(links.sha256,published.organizerPages.linkDraft.sha256);
    assert.notEqual(links.sha256,found.organizerPages.linkDraft.sha256);
    const latest=JSON.parse(await readFile(links.path));
    assert.equal(latest.cards[0].document.sourceSha256,sha(publication));
    assert.equal(latest.cards[0].firstReceiptSha256,first.receiptSha256);
    assert.equal(latest.cards[0].receiptSha256,second.receiptSha256);
    const old=await prepareCardLinks(copy,found.organizerPages.sha256);
    assert.equal(old.sha256,found.organizerPages.linkDraft.sha256);
    const base=join(copy,'first-cards',sha(card));
    const current=join(base,'revisions',second.sourceSha256);
    for (const path of [join(base,'receipt.json'),join(current,'receipt.json'),join(current,key+'.source'),
      join(copy,'watch-'+published.sha256+'.json'),join(copy,'summary-'+published.summarySha256+'.json'),
      join(copy,'organizers-'+pin+'.json'),links.path]) {
      const original=await readFile(path);
      await writeFile(path,'changed');
      await assert.rejects(offline,/archive_digest_mismatch|source_changed|archive_conflict/);
      assert.equal(await readFile(path,'utf8'),'changed');
      await writeFile(path,original);
    }
    await assert.rejects(prepareCardLinks(copy,'../bad'));
    assert.deepEqual(await offline(),links);
  });
  const secondDraft=JSON.parse(await readFile(second.reviewDraft.path));
  assert.equal(secondDraft.receiptSha256,second.receiptSha256);
  assert.equal(secondDraft.review.sourceSha256,second.sourceSha256);
  assert.deepEqual((await cycle()).organizerPages.pages[0].firstCards,[second]);
  assert.equal(sha(await readFile(first.receiptPath)),first.receiptSha256);
  await saveReview(key,{...secondDraft.review,editionId:full.editionId,tier1Reviewed:full.tier1Reviewed,
    publication:full.publication,stages:full.stages,fixtures:full.fixtures},publication);
  bodies[card]=publication.replace('12:00','12:30');
  const rescheduled=await cycle();
  assert.equal(rescheduled.organizerPages.pages[0].status,'document_changed');
  assert.equal(rescheduled.organizerPages.pages[0].firstCards[0].sourceSha256,sha(bodies[card]));
  bodies[card]=publication;
  const ready=await cycle();
  assert.equal(ready.reviews[0].organizerStatus,'schedule_matches');
  assert.equal(ready.reviews[0].slots,13);
  assert.equal(ready.organizerPages.pages[0].catalogueStatus,'reviewed_candidate');
  assert.equal(ready.status,'planned_capacity_possible');
  const baseline=structuredClone(input.watch.reviews[0]);
  await t.test('explicit links survive polling, expire per meeting and replay without the live review',async()=>{
    const linkPath=join(root,key+'.links.json');
    const approval={format:'h2-fissure-reviewed-links-v1',key,cycleSha256:ready.organizerPages.sha256,
      reviewedAt:'2027-01-07T22:06:00.000Z',
      links:pendingIds.slice(0,2).map((meetingId,i)=>({meetingId,slot:full.fixtures[i].slot}))};
    await writeFile(linkPath,JSON.stringify(approval));
    input.setTime('2027-01-07T22:07:00Z');
    const callsBefore=input.calls.length;
    const local=await prepareCardLinks(reports,ready.organizerPages.sha256,{organizers:root,now:input.now});
    assert.deepEqual(local.needsExplicitLink,pendingIds.slice(2));
    assert.equal(local.linkReview.checkedAt,'2027-01-07T22:07:00.000Z');
    assert.equal(input.calls.length,callsBefore);
    const confirmed=await cycle();
    const links=confirmed.organizerPages.linkDraft;
    assert.notEqual(ready.sha256,confirmed.sha256);
    assert.deepEqual(links.linkReview.confirmedMeetingIds,pendingIds.slice(0,2));
    assert.equal(links.linkReview.watchSha256,ready.sha256);
    assert.deepEqual(links.needsExplicitLink,pendingIds.slice(2));
    assert.deepEqual(confirmed.remaining,ready.remaining);
    assert.deepEqual(confirmed.mapBudget,ready.mapBudget);
    input.setTime('2027-01-07T22:08:00Z');
    for (const change of [{scheduledAt:'2027-01-09T12:30:00Z'},{teamIds:['3','4']}]) {
      input.watch.reviews[0]=structuredClone(baseline);
      Object.assign(input.watch.reviews[0].slots[0],change);
      const changed=await cycle();
      assert.equal(changed.remaining,null);
      assert.equal(changed.reviews[0].slots,0);
      assert.deepEqual(changed.organizerPages.linkDraft.linkReview.confirmedMeetingIds,[pendingIds[1]]);
      assert.deepEqual(changed.organizerPages.linkDraft.needsExplicitLink,[pendingIds[0],...pendingIds.slice(2)]);
    }
    input.watch.reviews[0]=structuredClone(baseline);
    bodies[card]=publication+' changed';
    const revised=await cycle();
    assert.deepEqual(revised.organizerPages.linkDraft.needsExplicitLink,pendingIds);
    assert.deepEqual(revised.organizerPages.linkDraft.linkReview.confirmedMeetingIds,[]);
    bodies[card]=publication;
    await writeFile(linkPath,JSON.stringify({...approval,links:[approval.links[0],approval.links[0]]}));
    assert.equal((await cycle(1)).status,'organizer_check_incomplete');
    await unlink(linkPath);
    const calls=input.calls.length;
    const replay=()=>prepareCardLinks(reports,confirmed.organizerPages.sha256);
    assert.deepEqual(await replay(),links);
    assert.equal(input.calls.length,calls);
    const archivedLinks=join(reports,'fissure-reviewed-links-'+links.linkReview.sha256+'.json');
    const bytes=await readFile(archivedLinks);
    await writeFile(archivedLinks,'changed');
    await assert.rejects(replay,/h2_archive_digest_mismatch/);
    await writeFile(archivedLinks,bytes);
    assert.deepEqual((await prepareCardLinks(reports,ready.organizerPages.sha256)).needsExplicitLink,pendingIds);
  });
  for (const kind of ['stage','teams','time']) {
    const provider=structuredClone(baseline);
    if (kind==='stage') {
      provider.stages[0].id='999';
      for (const slot of provider.slots) slot.stageId='999';
    } else if (kind==='teams') provider.slots[0].teamIds=['3','4'];
    else provider.slots[0].scheduledAt='2027-01-09T12:30:00Z';
    input.watch.reviews[0]=provider;
    const pending=await cycle();
    assert.equal(pending.status,'schedule_unconfirmed');
    assert.equal(pending.reviews[0].slots,0);
    assert.deepEqual(pending.organizerPages.linkDraft.needsExplicitLink,pendingIds);
    assert.equal(JSON.parse(await readFile(pending.organizerPages.linkDraft.path)).providerChecklist.references,null);
    const pendingWatch=JSON.parse(await readFile(pending.path));
    assert.deepEqual(pendingWatch.reviews[0].slots,[]);
    assert.equal(pendingWatch.reviews[1].reviewOnlyMeetingIds,undefined);
    assert.equal(pending.remaining,null);
    const {status,differences}=pending.reviews[0].organizerComparison;
    assert.equal(status,kind==='stage'?'stage_lists_disagree':'schedule_disagrees');
    if (kind==='stage') assert.deepEqual(differences,[{reason:'stage_lists_disagree',organizerOnly:['111'],providerOnly:['999']}]);
    if (kind==='teams') assert.equal(differences[0].reason,'teams_disagree');
    if (kind==='time') assert.deepEqual(differences.map(d=>[d.slot[1],d.organizerCount,d.providerCount]),[
      ['2027-01-09T12:00:00.000Z',1,0],['2027-01-09T12:30:00.000Z',0,1]]);
  }
});

test('after calendar opening, the two full organizer schedules allow a corroborated refresh',async()=>{
  const input = organizerWindowFixture('2027-01-09T11:59:59.999Z');
  const report = await checkH2FutureWatch(input);
  assert.deepEqual(report.reviews.map(row=>row.slots.length),[13,12]);
  assert.equal(report.organizerCutoff.firstScheduledAt,'2027-01-09T12:00:00.000Z');
  assert.equal(input.calls.length,4);
  assert(input.calls.every(call=>call.deadline===Date.parse(report.organizerCutoff.firstScheduledAt)));
  assert(report.reviews.every(row=>row.verifiedFirstStart === null && !row.registrationAllowed));
});

test('partial organizer data does not extend the earlier calendar limit',async()=>{
  const input = organizerWindowFixture();
  input.documents['dreamleague-31'].review.publication = 'partial';
  const report = await checkH2FutureWatch(input);
  assert(!report.organizerCutoff);
  assert.equal(report.reviews[0].status,'watch_window_reached');
  assert.equal(report.reviews[0].slots.length,0);
  assert.equal(input.calls.length,2);
});

test('both editions stop at the first series and a response crossing the deadline is discarded',async()=>{
  const atDeadline = organizerWindowFixture('2027-01-09T12:00:00Z');
  const stopped = await checkH2FutureWatch(atDeadline);
  assert.equal(atDeadline.calls.length,0);
  assert(stopped.reviews.every(row=>row.status === 'watch_deadline_reached'));

  const input = organizerWindowFixture('2027-01-09T11:59:59.999Z');
  const report = await checkH2FutureWatch({...input,read:async (...args)=>{
    const result = await input.read(...args);
    if (input.calls.length === 4) input.setTime('2027-01-09T12:00:00Z');
    return result;
  }});
  assert.equal(input.calls.length,4);
  assert(report.reviews.every(row=>row.slots.length === 0));
  assert.equal(report.reviews[0].status,'watch_deadline_reached');
  assert.equal(report.reviews[1].error,'watch_deadline_reached');
});

test('after opening, a provider change must corroborate before either schedule is returned',async()=>{
  const input = organizerWindowFixture();
  input.watch.reviews[0].slots[0].scheduledAt = '2027-01-09T12:30:00.000Z';
  const report = await checkH2FutureWatch(input);
  assert(report.reviews.every(row=>row.status === 'organizer_schedule_uncorroborated' && !row.slots.length));
});

test('one readiness invocation archives the same watch it summarizes, including an unconfirmed reschedule',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'h2-readiness-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const input=organizerWindowFixture();
  const catalogue=join(root,'catalogue.json'),shared=join(root,'shared.json'),directory=join(root,'archive');
  await writeFile(catalogue,JSON.stringify(input.dl31Catalogue));
  for (const [key,doc] of Object.entries(input.documents)) {
    await writeFile(join(root,key+'.review.json'),JSON.stringify(doc.review));
    await writeFile(join(root,key+'.source'),doc.bytes);
  }
  const sharedBytes=Buffer.from(JSON.stringify({pandaScoreMeetingIds:[]}));
  await writeFile(shared,sharedBytes);
  const args=['readiness',catalogue,root,shared,sha(sharedBytes)];
  const options={directory,read:input.read,now:input.now,loadExclusions:async(path,digest)=>{
    const bytes=await readFile(path);
    assert.equal(sha(bytes),digest,'exclusion_input_digest_mismatch');
    return {inventories:[JSON.parse(bytes)],registrySha256:digest};
  }};
  await assert.rejects(runH2WatchCommand([...args.slice(0,-1),sha('other')],options),/exclusion_input_digest_mismatch/);
  assert.equal(input.calls.length,0);
  const ready=await runH2WatchCommand(args,options);
  assert.equal(input.calls.length,4);
  assert.equal(ready.status,'planned_capacity_possible');
  assert.deepEqual(ready.remaining,{series:25,minMaps:50,maxMaps:75});
  const [watch,summary]=await Promise.all([readFile(ready.path),readFile(ready.summaryPath)]);
  assert.deepEqual(ready.mapBudget,{limit:300,minMaps:50,maxMaps:75,status:'within_limit'});
  assert.deepEqual(ready.mapBudget,JSON.parse(summary).mapBudget);
  assert.equal(JSON.parse(summary).watchSha256,sha(watch));
  assert.equal(ready.sha256,sha(watch));
  assert.equal(ready.summarySha256,sha(summary));
  assert.equal(JSON.parse(watch).dl31CatalogueSha256,sha(await readFile(catalogue)));
  assert.equal(JSON.parse(summary).registrationPerformed,false);
  const repeated=await Promise.all([runH2WatchCommand(args,options),runH2WatchCommand(args,options)]);
  assert.deepEqual(repeated,[ready,ready]);
  assert.equal((await readdir(directory)).length,2);
  input.watch.reviews[0].slots[0].scheduledAt='2027-01-09T12:30:00.000Z';
  input.setTime('2027-01-08T10:15:00Z');
  const pending=await runH2WatchCommand(args,options);
  assert.equal(pending.status,'schedule_unconfirmed');
  assert.equal(pending.remaining,null);
  assert.equal(pending.mapBudget,null);
  assert(pending.reviews.every(row=>row.status==='organizer_schedule_uncorroborated'));
  assert.equal(JSON.parse(await readFile(pending.summaryPath)).watchSha256,sha(await readFile(pending.path)));
  assert.deepEqual(await readFile(ready.summaryPath),summary);
  assert.equal((await readdir(directory)).length,4);
  const key='fissure-2027-january';
  const doc=input.documents[key];
  doc.review.fixtures[0].scheduledAt=input.watch.reviews[0].slots[0].scheduledAt;
  doc.review.observedAt=new Date(input.now()).toISOString();
  doc.bytes=Buffer.from('Synthetic updated calendar: '+JSON.stringify(doc.review.fixtures));
  doc.review.sourceSha256=sha(doc.bytes);
  await writeFile(join(root,key+'.source'),doc.bytes);
  await writeFile(join(root,key+'.review.json'),JSON.stringify(doc.review));
  const updated=await runH2WatchCommand(args,options);
  assert.equal(updated.status,'planned_capacity_possible');
  assert.deepEqual(updated.remaining,ready.remaining);
  const updatedSummary=JSON.parse(await readFile(updated.summaryPath));
  assert.equal(updatedSummary.earliestCorroboratedStart,'2027-01-09T12:30:00.000Z');
  assert.equal(updatedSummary.watchSha256,sha(await readFile(updated.path)));
});

test('scheduled readiness forwards full BO5 budget risk despite an excluded meeting',async t=>{
  const root=await mkdtemp(join(tmpdir(),'h2-map-budget-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const input=organizerWindowFixture(undefined,[...Array(99).fill(3),5]);
  const catalogue=join(root,'catalogue.json');
  await writeFile(catalogue,JSON.stringify(input.dl31Catalogue));
  for (const [key,doc] of Object.entries(input.documents)) {
    await writeFile(join(root,key+'.review.json'),JSON.stringify(doc.review));
    await writeFile(join(root,key+'.source'),doc.bytes);
  }
  const {exitCode,report}=await runH2ScheduleCycle(root,()=>runH2WatchCommand(['readiness',catalogue,root],{
    directory:join(root,'archive'),read:input.read,now:input.now,
    loadCurrentSources:async()=>({registry:Buffer.from('synthetic')}),
    loadExclusions:async()=>({inventories:[{pandaScoreMeetingIds:['1000']}]}),
  }));
  assert.equal(exitCode,0);
  assert.equal(report.status,'map_budget_at_risk');
  assert.equal(report.remaining.maxMaps,299);
  assert.deepEqual(report.mapBudget,{limit:300,minMaps:201,maxMaps:302,status:'at_risk'});
  assert.deepEqual(JSON.parse(await readFile(report.summaryPath)).mapBudget,report.mapBudget);
  assert.equal(input.calls.length,4);
});

test('default readiness reads the registry each time and never substitutes an older successful summary',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'h2-current-exclusions-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const input=organizerWindowFixture();
  for (const [key,doc] of Object.entries(input.documents)) {
    await writeFile(join(root,key+'.review.json'),JSON.stringify(doc.review));
    await writeFile(join(root,key+'.source'),doc.bytes);
  }
  const catalogue=join(root,'catalogue.json'),directory=join(root,'archive');
  await writeFile(catalogue,JSON.stringify(input.dl31Catalogue));
  const args=['readiness',catalogue,root];
  const snapshot=ids=>Buffer.from(JSON.stringify({pandaScoreMeetingIds:ids}));
  let registry=snapshot([]),reads=0;
  const options={directory,read:input.read,now:input.now,
    loadCurrentSources:async needRegistry=>{
      assert.equal(needRegistry,true);
      reads++;
      return {registry};
    },
    loadExclusions:async(path,digest)=>{
      assert.equal(path,h2SourceArchivePath(sha(registry)));
      assert.equal(digest,sha(registry));
      return {inventories:[JSON.parse(registry)],registrySha256:digest};
    }};
  const first=await runH2WatchCommand(args,options);
  assert.equal(first.remaining.series,25);
  registry=snapshot(['1000']);
  const second=await runH2WatchCommand(args,options);
  assert.equal(reads,2);
  assert.equal(second.remaining.series,24);
  assert.equal(second.registrySha256,sha(registry));
  assert.equal(JSON.parse(await readFile(second.summaryPath)).registrySha256,second.registrySha256);
  const archived=await readdir(directory);
  const calls=input.calls.length;
  for (const reason of ['registry_unavailable','r4_unavailable','r4_digest_mismatch']) {
    const result=await runH2WatchCommand(args,{...options,loadCurrentSources:async()=>({reason})});
    assert.equal(result.status,'incomplete');
    assert.equal(result.reason,reason);
    assert.equal(result.summaryPath,undefined);
  }
  await assert.rejects(runH2WatchCommand([...args,first.registryPath],options),/usage:/);
  assert.equal(input.calls.length,calls);
  assert.deepEqual(await readdir(directory),archived);
  const pinned=await runH2WatchCommand([...args,second.registryPath,second.registrySha256],{
    ...options,loadCurrentSources:()=>assert.fail('explicit snapshot contacted registry')});
  assert.deepEqual(pinned,second);
});

for (const [edition,movedTo] of [
  ['fissure-2027-january','2027-01-09T12:30:00.000Z'],
  ['dreamleague-31','2027-01-20T11:30:00.000Z'],
]) {
  test('a corroborated reschedule keeps the meeting exactly once through rehearsal: '+edition,async()=>{
    const input=organizerWindowFixture();
    const provider=input.watch.reviews.find(event=>event.key===edition);
    const slot=provider.slots[0];
    const originalTime=slot.scheduledAt;
    const doc=input.documents[edition];
    const official=doc.review.fixtures.find(row=>row.slot==='S'+slot.matchId);
    for (const document of Object.values(input.documents)) document.reviewFileSha256=sha(JSON.stringify(document.review));

    async function snapshot() {
      const report=await checkH2FutureWatch(input);
      const watchBytes=Buffer.from(JSON.stringify({...report,syntheticOnly:true}));
      return buildReadinessSnapshot(watchBytes,input.documents,{inventories:[{pandaScoreMeetingIds:[]}]},input.now());
    }
    function rehearse(current,saved=current.summary) {
      const bytes=Buffer.from(JSON.stringify(saved));
      return rehearseReviewedSchedules(bytes,sha(bytes),current,saved.candidateSha256,new Date(input.now()).toISOString());
    }

    const updateOrganizer=()=>{
      official.scheduledAt=movedTo;
      doc.review.observedAt=new Date(input.now()).toISOString();
      doc.bytes=Buffer.from('Synthetic organizer schedule revision: '+JSON.stringify(doc.review.fixtures));
      doc.review.sourceSha256=sha(doc.bytes);
      doc.reviewFileSha256=sha(JSON.stringify(doc.review));
    };
    const updateProvider=()=>{slot.scheduledAt=movedTo;};
    const [first,second]=edition==='fissure-2027-january' ? [updateProvider,updateOrganizer] : [updateOrganizer,updateProvider];
    const before=await snapshot(), original=rehearse(before);
    const originalBytes=JSON.stringify(original);
    input.setTime('2027-01-08T10:15:00Z');
    first();
    const pending=await snapshot();
    assert.equal(pending.summary.status,'schedule_unconfirmed');
    assert.throws(()=>rehearse(pending),/insufficient_reviewed_schedule/);

    input.setTime('2027-01-08T10:30:00Z');
    second();
    const updated=await snapshot(), receipt=rehearse(updated);
    assert.throws(()=>rehearse(updated,before.summary),/readiness_inputs_changed/);
    const allSlots=receipt.scopes.flatMap(event=>event.slots);
    assert.equal(allSlots.length,25);
    assert.equal(new Set(allSlots.map(row=>row.matchId)).size,25);
    const expected=structuredClone(original.scopes);
    const previous=expected.find(event=>event.key===edition).slots.find(row=>row.matchId===slot.matchId);
    assert.equal(previous.scheduledAt,originalTime);
    previous.scheduledAt=movedTo;
    assert.deepEqual(receipt.scopes,expected);
    assert.deepEqual(receipt.remaining,original.remaining);
    assert.equal(receipt.earliestSeriesAt,allSlots.map(row=>row.scheduledAt).sort()[0]);
    assert.notEqual(receipt.readinessSha256,original.readinessSha256);
    assert.deepEqual(rehearse(await snapshot()),receipt);
    assert.equal(JSON.stringify(original),originalBytes);
    assert.equal(receipt.registrationPerformed,false);
  });
}
