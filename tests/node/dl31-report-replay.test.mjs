import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readdir,readFile,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {bindingV2Sha as sha} from '../../tools/research/conditional-tournament-binding-v2.mjs';
import {makeDl31SyntheticCapture,pc2R4ReviewArgs} from '../fixtures/dl31-synthetic-schedule.mjs';
import {prepareDl31OwnerReview} from '../../tools/research/prepare-dl31-registration.mjs';

async function capture(t,meetingIds = ['1','2']) {
  const directory = await mkdtemp(join(tmpdir(),'dl31-replay-'));
  t.after(async () => {
    for (const file of await readdir(directory)) await unlink(join(directory,file));
    await rmdir(directory);
  });
  return makeDl31SyntheticCapture(directory,meetingIds);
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

function preparationCli(command,args) {
  const result = spawnSync(process.execPath,['tools/research/prepare-dl31-registration.mjs',command,...args],{
    encoding:'utf8',timeout:120_000,
  });
  assert.ifError(result.error);
  return result;
}

function checkInputs(args) {
  const result = preparationCli('check-inputs',args);
  return {code:result.status,result:JSON.parse(result.stdout)};
}

test('check-inputs reports a missing package and rejects an unpinned report without a schedule', async t => {
  const {directory,put} = await capture(t);
  const args = ['missing-model','missing-local','local-pin','missing-peer','peer-pin',directory];
  const blocked = reason => ({code:1,result:{status:'inputs_unavailable',stage:'handoff',
    reasons:[reason],registrationPerformed:false}});
  assert.deepEqual(checkInputs(args),blocked('input_file_missing'));
  await put('pc2-december-exposure-review-20261211.json',{privateSha:sha('old inventory')});
  assert.deepEqual(checkInputs(args),blocked('handoff_report_digest_mismatch'));
});

test('compare-exclusions refuses altered bytes and a shared registry export before reading r4',async t => {
  const {directory,put} = await capture(t);
  const name = 'shared-export.json';
  const digest = await put(name,{format:'series-exposure-review-v1',sharedRegistry:{revisions:[]}});
  const args = [join(directory,name),'0'.repeat(64),directory];
  const altered = preparationCli('compare-exclusions',args);
  assert.equal(altered.status,1);
  assert.match(altered.stderr,/digest mismatch/);
  const shared = preparationCli('compare-exclusions',[args[0],digest,directory]);
  assert.equal(shared.status,1);
  assert.match(shared.stderr,/shared aggregate cannot certify a PC inventory/);
});

test('compare-exclusions counts only added IDs in their own namespaces', {
  skip:!process.env.DL31_TEST_R4_INTAKE && 'requires the restored private PC2 inventory',
}, async t => {
  const {directory,put} = await capture(t);
  const intake = process.env.DL31_TEST_R4_INTAKE;
  const source = JSON.parse(await readFile('.tools/pc2-h2-local-exposure-20261211.json','utf8'));
  const file = 'offline-export.json';
  const check = async report => {
    const digest = await put(file,report);
    const result = preparationCli('compare-exclusions',[join(directory,file),digest,intake]);
    assert.equal(result.status,0,result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.deepEqual(summary.report,{capturedAt:source.capturedAt,sha256:digest});
    assert.deepEqual(summary.baseline,{revision:'r4',sha256:'c176b2387e204ed47bcdb68d87493e1ed6676b54f70373083cc3c14f8005cae2'});
    assert.equal(summary.registrationPerformed,false);
    return summary;
  };
  const unchanged = await check(source);
  assert.equal(unchanged.status,'no_new_ids');
  assert.deepEqual(unchanged.addedCounts,{mapIds:0,openDotaSeriesIds:0,pandaScoreMeetingIds:0});
  const syntheticId = '9007199254740993';
  const mapId = source.mapIds[0];
  const report = {...source,mapIds:[...source.mapIds,syntheticId],
    seriesKeys:[...source.seriesKeys,JSON.stringify(['opendota',mapId]),JSON.stringify(['pandascore',mapId]),
      JSON.stringify(['pandascore',syntheticId])],
    summary:{maps:source.summary.maps+1,openDotaSeries:source.summary.openDotaSeries+1,
      pandaScoreSeries:source.summary.pandaScoreSeries+2}};
  const changed = await check(report);
  assert.equal(changed.status,'new_ids_found');
  assert.deepEqual(changed.addedCounts,{mapIds:1,openDotaSeriesIds:1,pandaScoreMeetingIds:2});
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
  const run = (schedule,...packageArgs) => prepareDl31OwnerReview(pc2R4ReviewArgs(schedule,...packageArgs),reviewTime);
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
  assert.deepEqual(checkInputs(pc2R4ReviewArgs([],staging)),{code:1,result:{
    status:'inputs_unavailable',stage:'handoff',reasons:['private_exposure_changed'],registrationPerformed:false,
  }});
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
  const preflight = checkInputs(pc2R4ReviewArgs([], ...packageArgs));
  assert.equal(preflight.code,0);
  assert.equal(preflight.result.status,'inputs_verified');
  assert(preflight.result.registryRevisionCount > 0);
  assert.match(preflight.result.exclusionUnionSha256,/^[a-f0-9]{64}$/);
  for (const field of ['handoffReportSha','privateSha','candidateSha256','environmentSha256']) {
    assert.equal(preflight.result[field],control.evidence.manifest[field]);
  }
  assert.equal(preflight.result.registrationPerformed,false);
  const expectedReviews = Object.fromEntries(Object.entries(control.evidence.pcReviews)
    .map(([source,{capturedAt,sha256}]) => [source,{capturedAt,sha256}]));
  assert.deepEqual(preflight.result.pcReviews,expectedReviews);
  const mismatchedCandidate = pc2R4ReviewArgs([], ...packageArgs);
  mismatchedCandidate[0] = join(intake,'pc2-december-exposure-review-20261211.json');
  assert.deepEqual(checkInputs(mismatchedCandidate),{code:1,result:{
    status:'inputs_unavailable',stage:'runtime',reasons:['candidate_digest_mismatch'],
    registrationPerformed:false,pcReviews:expectedReviews,
  }});
  const current = JSON.parse(control.inventoryText);
  for (const [field,ids] of Object.entries(frozen)) {
    const liveIds = new Set(current[field]);
    assert(ids.every(id => liveIds.has(id)),field+' missing IDs from the frozen handoff');
  }

  const blocked = await run(dirtyArgs,intake);
  assert.deepEqual(blocked,{status:'unavailable',reasons:['TARGET_SERIES_ALREADY_EXPOSED'],
    excludedSeries:[hit],digest:null,registrationPerformed:false});
  t.diagnostic('Two synthetic 25-slot schedules. Verified handoff blocked one fixture and accepted the clean control for review.');

  await t.test('fresh exclusions extend the preflight union and block the affected slot',async () => {
    const [candidate,pc1Path,,peer,peerSha] = pc2R4ReviewArgs([]);
    const extra = {
      mapIds:['9007199254740993'],
      openDotaSeriesIds:['9007199254740995'],
      pandaScoreMeetingIds:[syntheticIds[12],'8000040'],
    };
    const updatedReport = JSON.parse(await readFile(pc1Path,'utf8'));
    updatedReport.capturedAt = preflight.result.pcReviews.peer.capturedAt;
    updatedReport.mapIds.push(...extra.mapIds);
    updatedReport.seriesKeys.push(
      ...extra.openDotaSeriesIds.map(id => JSON.stringify(['opendota',id])),
      ...extra.pandaScoreMeetingIds.map(id => JSON.stringify(['pandascore',id])),
    );
    updatedReport.summary.maps += extra.mapIds.length;
    updatedReport.summary.openDotaSeries += extra.openDotaSeriesIds.length;
    updatedReport.summary.pandaScoreSeries += extra.pandaScoreMeetingIds.length;
    const name = 'synthetic-fresh-exposure.json';
    const digest = await clean.put(name,updatedReport);
    const reportPath = join(clean.directory,name);

    const compared = preparationCli('compare-exclusions',[reportPath,digest,intake]);
    assert.equal(compared.status,0,compared.stderr);
    const comparison = JSON.parse(compared.stdout);
    assert.equal(comparison.status,'new_ids_found');
    assert.deepEqual(comparison.addedCounts,{mapIds:1,openDotaSeriesIds:1,pandaScoreMeetingIds:2});

    // Build the expected result separately, preserving every ID in the previous union.
    const expected = Object.fromEntries(Object.entries(current).map(([field,ids]) => {
      assert(extra[field].every(id => !ids.includes(id)),field+' fixture already present');
      return [field,[...ids,...extra[field]].sort()];
    }));
    const args = [candidate,reportPath,digest,peer,peerSha,intake];
    const updated = checkInputs(args);
    assert.equal(updated.code,0);
    assert.equal(updated.result.status,'inputs_verified');
    assert.equal(updated.result.registrationPerformed,false);
    assert.equal(updated.result.registryRevisionCount,preflight.result.registryRevisionCount,'registry changed during the rehearsal');
    assert.deepEqual(updated.result.pcReviews.local,{capturedAt:updatedReport.capturedAt,sha256:digest});
    assert.deepEqual(updated.result.exclusionCounts,Object.fromEntries(
      Object.entries(expected).map(([field,ids]) => [field,ids.length])));
    assert.equal(updated.result.exclusionUnionSha256,sha(JSON.stringify(expected)));
    assert.notEqual(updated.result.exclusionUnionSha256,preflight.result.exclusionUnionSha256);

    const affected = await prepareDl31OwnerReview([...cleanArgs,...args],reviewTime);
    assert.deepEqual(affected,{status:'unavailable',reasons:['TARGET_SERIES_ALREADY_EXPOSED'],
      excludedSeries:[syntheticIds[12]],digest:null,registrationPerformed:false});
    assert.equal(sha(await readFile(join(intake,unionName))),comparison.baseline.sha256);
  });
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
