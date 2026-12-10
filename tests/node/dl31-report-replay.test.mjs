import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {bindingV2Sha as sha} from '../../tools/research/conditional-tournament-binding-v2.mjs';
import {catalogStatus,catalogUrls,readDl31SchedulePolicy} from '../../tools/research/check-dl31-catalogs.mjs';
import {prepareDl31Schedule,reviewDl31Schedule} from '../../tools/research/review-dl31-schedule.mjs';
import {verifyDl31Report} from '../../tools/research/verify-dl31-report.mjs';
import {prepareDl31OwnerReview} from '../../tools/research/prepare-dl31-registration.mjs';

async function capture(t,meetingIds = ['1','2']) {
  const directory = await mkdtemp(join(tmpdir(),'dl31-replay-'));
  t.after(async () => {
    for (const file of await readdir(directory)) await unlink(join(directory,file));
    await rmdir(directory);
  });
  const put = async (file,value) => {
    const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    await writeFile(join(directory,file),bytes);
    return sha(bytes);
  };

  const checkedAt = '2027-01-19T13:05:00.000Z';
  const fetchedAt = '2027-01-19T13:04:00.000Z';
  const page = {number:'1',size:'100',total:String(meetingIds.length),hasNext:false};
  const edition = {id:700,league_id:4125,league:{id:4125},videogame:{slug:'dota-2'},
    season:31,year:2027,slug:'dreamleague-31-2027',name:null,tournaments:[
      {id:701,name:'Group Stage',league_id:4125,serie_id:700},
      {id:702,name:'Playoffs',league_id:4125,serie_id:700},
    ]};
  const sources = {
    valve:{url:catalogUrls.valve,fetchedAt,
      sha256:await put('valve',{infos:[{league_id:123,name:'DreamLeague Season 31'}]}),ids:['123']},
    opendota:{url:catalogUrls.opendota,fetchedAt,
      sha256:await put('opendota',[{leagueid:123,name:'DreamLeague Season 31',tier:'professional'}]),ids:['123']},
    editions:{url:catalogUrls.editions,fetchedAt,sha256:await put('editions',[edition]),ids:['700'],page:{...page,total:'1'}},
  };
  const report = {format:'dl31-catalog-precheck-v1',status:catalogStatus(sources),registrationPerformed:false,
    directory:'.tools/original-location',checkedAt,sources};

  const {proposal,policy,proposalSha256,policySha256} = await readDl31SchedulePolicy();
  const organizerSha256 = await put('organizer','Synthetic organizer schedule');
  const organizer = {format:'dl31-organizer-schedule-review-v2',sourceUrl:'https://pro.eslgaming.com/dreamleague/',
    sourceSha256:organizerSha256,editionId:'700',
    stages:[{id:'701',role:'main_group_stage'},{id:'702',role:'main_playoffs'}],
    fixtures:[
      ...meetingIds.slice(0,-1).map((_,index) => ({
        slot:'Group A / '+(index+1),stageId:'701',bestOf:2,teamIds:['11','12'],
        scheduledAt:new Date(Date.parse('2027-01-20T11:00:00Z')+index*3_600_000).toISOString(),
      })),
      {slot:'Final',stageId:'702',scheduledAt:'2027-01-31T12:00:00Z',bestOf:5,teamIds:['13','14']},
    ]};
  const reviewSha256 = await put('organizer-review.json',organizer);
  const review = prepareDl31Schedule(proposal.scope,organizer,edition,organizerSha256);
  const body = organizer.fixtures.map((row,index) => ({id:Number(meetingIds[index]),league_id:4125,serie_id:700,tournament_id:row.stageId,
    videogame:{slug:'dota-2'},number_of_games:row.bestOf,status:'not_started',scheduled_at:row.scheduledAt,
    opponents:row.teamIds.map(id => ({type:'Team',opponent:{id}}))}));
  const schedulePages = [];
  const computed = await reviewDl31Schedule(review,proposal.window,policy,async url => {
    schedulePages.push({url:url.href,file:'schedule-1',fetchedAt,sha256:await put('schedule-1',body),page});
    return {body,page,fetchedAt};
  });
  report.schedule = {...computed,proposalSha256,policySha256,organizerSha256,reviewSha256,schedulePages};
  return {directory,report,put,save:() => put('report.json',report),verify:digest => verifyDl31Report(directory,digest)};
}

test('replays a relocated schedule report and accepts existing snapshots without policy fields', async t => {
  const {report,save,verify} = await capture(t);
  const original = await save();
  assert.equal((await verify(original)).scheduleStatus,'schedule_fixtures_match');
  delete report.schedule.proposalSha256;
  delete report.schedule.policySha256;
  assert.equal((await verify(await save())).scheduleStatus,'schedule_fixtures_match');
  delete report.schedule;
  assert.equal((await verify(await save())).scheduleStatus,null);
});

test('preparation stops at verified schedule blockers before opening candidate or exclusion files', async t => {
  const {directory,save}=await capture(t);
  const digest=await save();
  const args=[directory,digest,'absent-model','absent-local','pin','absent-peer','pin','absent-package'];
  const result=await prepareDl31OwnerReview(args,'2027-01-20T11:00:00.000Z');
  assert.deepEqual(result,{
    status:'unavailable',reasons:['SAMPLE_SIZE_UNVERIFIED','REGISTRATION_WINDOW_CLOSED'],
    digest:null,registrationPerformed:false,
  });
});

const reviewTime = '2027-01-19T13:06:00.000Z';
const syntheticIds = Array.from({length:25},(_,i) => String(8000000+i));

test('a complete synthetic 25-slot schedule passes schedule-only preparation', async t => {
  const {directory,save} = await capture(t,syntheticIds);
  const result = await prepareDl31OwnerReview(['check-schedule',directory,await save()],reviewTime);
  assert.equal(result.status,'schedule_ready_for_package_preparation');
  assert.deepEqual(result.reasons,[]);
  assert.equal(result.registrationPerformed,false);
});

test('full preparation rejects a self-declared handoff and the old loose-file syntax', async t => {
  const {directory,save,put} = await capture(t,syntheticIds);
  const args = [directory,await save(),'unused-model','local','local-pin','peer','peer-pin'];
  await put('pc2-december-exposure-review-20261211.json',{privateSha:sha('old inventory')});
  await assert.rejects(prepareDl31OwnerReview([...args,directory],reviewTime),/handoff_report_digest_mismatch/);
  await assert.rejects(prepareDl31OwnerReview([...args,'old inventory',sha('old inventory')],reviewTime),/usage:/);
});

test('PC2 restored r4 blocks a newly exposed fixture during full preparation', {
  skip:!process.env.DL31_TEST_R4_INTAKE && 'requires the restored private PC2 inventory and evaluator',
}, async t => {
  const intake = process.env.DL31_TEST_R4_INTAKE;
  const receipt = await readFile(join(intake,'pc2-december-exposure-review-20261211.json'));
  assert.equal(sha(receipt),'63c8674fcf6cf716f7e4e413cfb657d41f5e741afb09bcb6f3d49caf0784bd49');
  const r4 = JSON.parse(receipt);
  const union = await readFile(join(intake,'pc2-dl31-union-20261211-r4.json'));
  assert.equal(sha(union),r4.registrationUnionSha256);
  const frozen = JSON.parse(union);
  const excluded = new Set(frozen.pandaScoreMeetingIds);
  const hit = r4.added.pandaScoreMeetingIds[0];
  assert(excluded.has(hit) && syntheticIds.every(id => !excluded.has(id)));
  const dirtyIds = [...syntheticIds];
  dirtyIds[12] = hit;

  const clean = await capture(t,syntheticIds), dirty = await capture(t,dirtyIds);
  const cleanArgs = [clean.directory,await clean.save()], dirtyArgs = [dirty.directory,await dirty.save()];
  const oldFile = '.tools/pc2-dl31-private-exclusions-20261211-r3.json';
  const run = (schedule,...packageArgs) => prepareDl31OwnerReview([...schedule,'.tools/s304-hero-fit-r1/artifact.json',
    '../../.tools/pc2-h2-cross-pc-exclusions-20261205/s304-dl30-local-series-review-2026-11-22T22-31-14-197Z.json',
    '8b747015d726a0bdf99bbdfdb47bb62c4247237c24da0463f74967fe6d15646a',
    '.tools/pc2-h2-local-exposure-20261211.json','60eae30a0958003cbe238ea64c5c2e7d68262cd7bd1abd5ccc035307ff5feb1f',
    ...packageArgs],reviewTime);
  await assert.rejects(run(dirtyArgs,oldFile,'2bd48afa977dc4553035e1aeae9d306f09e40ec03ba57f79a622af24d5fef250'),/usage:/);
  const staging = clean.directory;
  const reportName = 'pc2-december-exposure-review-20261211.json';
  const privateName = 'pc2-dl31-private-exclusions-20261211-r4.json';
  const unionName = 'pc2-dl31-union-20261211-r4.json';
  await writeFile(join(staging,reportName),'{}');
  await assert.rejects(run(cleanArgs,staging),/handoff_report_digest_mismatch/);
  await writeFile(join(staging,reportName),receipt);
  await writeFile(join(staging,privateName),await readFile(oldFile));
  await writeFile(join(staging,unionName),union);
  await assert.rejects(run(cleanArgs,staging),/private_exposure_changed/);
  await writeFile(join(staging,privateName),await readFile(join(intake,privateName)));
  await writeFile(join(staging,unionName),'{}');
  await assert.rejects(run(cleanArgs,staging),/handoff_union_digest_mismatch/);

  const packageArgs = resolve(intake) === resolve('.tools/pc1-r4-intake') ? [] : [intake];
  const control = await run(cleanArgs,...packageArgs);
  assert.equal(control.status,'awaiting_owner_review');
  assert.equal(control.registrationPerformed,false);
  assert.deepEqual(control.reasons,[]);
  assert.deepEqual(control.evidence.slots.map(slot => slot.matchId),syntheticIds);
  assert.equal(control.evidence.manifest.privateSha,r4.privateSha);
  assert.equal(control.evidence.manifest.handoffReportSha,sha(receipt));
  assert.equal(sha(control.inventoryText),control.evidence.exclusionUnionSha256);
  const current = JSON.parse(control.inventoryText);
  for (const [field,ids] of Object.entries(frozen)) {
    const liveIds = new Set(current[field]);
    assert(ids.every(id => liveIds.has(id)),field+' missing IDs from the frozen handoff');
  }

  const blocked = await run(dirtyArgs,intake);
  assert.deepEqual(blocked,{status:'unavailable',reasons:['TARGET_SERIES_ALREADY_EXPOSED'],
    excludedSeries:[hit],digest:null,registrationPerformed:false});
  t.diagnostic('Two synthetic 25-slot schedules. Verified handoff blocked one fixture and accepted the clean control for review.');
});

test('schedule-only review reports first start and missing evidence from the verified archive', async t => {
  const {directory,report,save} = await capture(t);
  const now = '2027-01-19T13:06:00.000Z';
  const check = digest => prepareDl31OwnerReview(['check-schedule',directory,digest],now);
  const result = await check(await save());
  assert.deepEqual(result.reasons,['SAMPLE_SIZE_UNVERIFIED']);
  assert.equal(result.firstScheduledAt,report.schedule.firstScheduledAt);
  assert.deepEqual(result.catalogIds.editions,['700']);
  assert.equal(result.status,'schedule_unavailable');
  assert.equal(result.digest,null);
  assert.equal(result.registrationPerformed,false);
  const before = await save();
  delete report.schedule;
  const digest = await save();
  await assert.rejects(check(before),/digest_mismatch_report/);
  assert.equal((await check(digest)).firstScheduledAt,null);
});

test('rejects altered report bytes, raw files and a forged derived count', async t => {
  const {report,put,save,verify} = await capture(t);
  const original = await save();
  report.schedule.plannedSeries = 3;
  const changed = await save();
  await assert.rejects(verify(original),/digest_mismatch_report/);
  await assert.rejects(verify(changed),/schedule_summary_differs/);
  await put('schedule-1',[]);
  await assert.rejects(verify(changed),/digest_mismatch_schedule-1/);
});

test('rejects altered source clocks, page URLs and a changed proposal', async t => {
  const {report,save,verify} = await capture(t);
  const [page] = report.schedule.schedulePages;
  const fetchedAt = page.fetchedAt;
  page.fetchedAt = '2027-01-19T13:06:00.000Z';
  await assert.rejects(verify(await save()),/schedule_clock_out_of_order/);
  page.fetchedAt = fetchedAt;
  const url = page.url;
  page.url = 'https://api.pandascore.co/series/999/matches/upcoming?page=1';
  await assert.rejects(verify(await save()),/unexpected_schedule_page/);
  page.url = url;
  report.schedule.proposalSha256 = 'a'.repeat(64);
  await assert.rejects(verify(await save()),/proposal_digest_mismatch/);
});
