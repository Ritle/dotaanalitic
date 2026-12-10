import {executeDl31Assessment} from '../../../tools/research/dl31-assessment-execution.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {reserveVerifiedAssessment} from '../../../tools/research/check-dl31-assessment.mjs';
import {randomUUID} from 'node:crypto';
import {collectDl31FirstLeague} from '../../../tools/research/dl31-first-collection.mjs';
import {copyFile,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {exportDl31FirstArchive} from '../../../tools/research/export-dl31-first-archive.mjs';
import {readDl31FirstArchive} from '../../../tools/research/verify-dl31-first-archive.mjs';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {requiredRegistrationCode} from '../../../tools/research/conditional-registration.mjs';
import {sha} from '../../../tools/research/exposure-ledger-core.mjs';
import {exposureSnapshot} from '../../../tools/research/shared-exposure.mjs';
import {prepareDl31OwnerReview,reviewDl31Registration} from '../../../tools/research/prepare-dl31-registration.mjs';
import {makeDl31SyntheticCapture,makeDl31SyntheticFinalObservation,pc2R4ReviewArgs,withSyntheticPcExposure} from '../../../tests/fixtures/dl31-synthetic-schedule.mjs';
import {readDl31Registration,reconcileDl31FinalSlots} from '../../../tools/research/reconcile-dl31-final-slots.mjs';
import {prepareDl31EvaluationScope} from '../../../tools/research/prepare-dl31-evaluation-scope.mjs';
import {readVerifiedDl31Report} from '../../../tools/research/verify-dl31-report.mjs';
import {bindDl31EvaluationBundle} from '../../../tools/research/verify-dl31-evaluation-bundle.mjs';
import {dl31ReceiptStatus,registerDl31} from '../../../tools/research/register-dl31.mjs';
import {sql} from '../dist/index.js';

const firstStart = '2027-01-20T09:00:00.000Z';
const beforeStart = '2027-01-18T10:00:00.000Z';
let database: Awaited<ReturnType<typeof testDatabase>>;
let owner: string;
async function clock(time: string) {
  await sql`CREATE OR REPLACE FUNCTION conditional_real_registration_clock() RETURNS timestamptz LANGUAGE sql VOLATILE
    AS ${sql.lit("SELECT '"+time+"'::timestamptz")}`.execute(database.db);
}
beforeEach(async () => {
  database = await testDatabase();
  await clock(beforeStart);
  owner = (await sql<{id:string}>`INSERT INTO app_users(login,password_hash,account_role)
    VALUES('dl31-fixture',${'x'.repeat(40)},'owner') RETURNING id`.execute(database.db)).rows[0]!.id;
},60000);
afterEach(async () => { await database?.close(); },30000);

async function fixture() {
  const migration = 'packages/db/migrations/079_dl31_registration.sql';
  const checksum = sha(await readFile(new URL('../../../'+migration,import.meta.url)));
  const reservationMigration='packages/db/migrations/082_dl31_assessment_reservation.sql';
  const reservationChecksum=sha(await readFile(new URL('../../../'+reservationMigration,import.meta.url)));
  const executionMigration='packages/db/migrations/083_dl31_assessment_execution.sql';
  const executionChecksum=sha(await readFile(new URL('../../../'+executionMigration,import.meta.url)));
  const parity = JSON.parse(await readFile(new URL('../../../docs/evidence/s3-04-dl30-swiss-environment.json',import.meta.url),'utf8'));
  const parityText = JSON.stringify(parity);
  const paths = [...requiredRegistrationCode,...['check-dl31-catalogs','review-dl31-schedule','verify-dl31-report',
    'prepare-dl31-registration','register-dl31','check-dl30-swiss-environment'].map(name=>'tools/research/'+name+'.mjs')];
  const manifest = {code:{...Object.fromEntries(paths.map(path=>[path,sha('fixture')])),[migration]:checksum,
    [reservationMigration]:reservationChecksum,[executionMigration]:executionChecksum},
    candidateSha256:'9eb1e2c0c7736aab9afefdf15972d539f22173ba9569d01620712371a635167b',
    policySha256:'77fa352544f4938e8b1cd69a2772894cff6b34df4b954e97677d36ea10ce388f',
    proposalSha256:'2c8396b88d30d00b3f60d75d8c870e372aa2428502d0f87bfee02ca2eb767ec4',
    privateSha:sha('private'),parityText,paritySha256:sha(parityText),environmentSha256:parity.environmentSha256};
  const inventory = {mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]};
  const inventoryText = JSON.stringify(inventory);
  const exclusions = {inventory,report:{unionSha256:sha(inventoryText),sharedRegistry:{revisions:[sha('registry')]},
    reviews:{local:{sha256:sha('pc2'),capturedAt:beforeStart},peer:{sha256:sha('pc1'),capturedAt:beforeStart}}}};
  const series = Array.from({length:25},(_,i)=>({matchId:String(i+1)}));
  const report = {checkedAt:beforeStart,sources:{editions:{ids:['100']},opendota:{ids:['200']}},schedule:{
    ...manifest,status:'schedule_fixtures_match',firstScheduledAt:firstStart,plannedSeries:25,plannedMaps:{min:50,max:60},
    sampleSizePossible:true,series,fixtureComparison:{slots:series.map(({matchId})=>({slot:matchId,status:'matched',candidateIds:[matchId]}))}}};
  return {...reviewDl31Registration(report,sha('schedule'),exclusions,manifest,beforeStart),inventoryText};
}

it('issues one durable receipt across concurrent requests and returns the original on retry',async () => {
  const r = await fixture();
  const write = () => registerDl31(database.db,owner,r.digest,async () => r);
  const [a,b] = await Promise.all([write(),write()]);
  expect(a).toMatchObject({status:'registered',receiptSha256:r.digest,observedAt:beforeStart,activationAllowed:false});
  expect(b).toEqual(a);
  await clock(firstStart);
  expect(await registerDl31(database.db,owner,r.digest,()=>{throw Error('unexpected replay');})).toEqual(a);
  await expect(registerDl31(database.db,owner,sha('changed'),()=>r)).rejects.toThrow('dl31_receipt_conflict');
  await expect(sql`DELETE FROM dl31_registration_receipts`.execute(database.db)).rejects.toThrow('dl31_registration_immutable');
  await expect(sql`UPDATE dl31_registration_plans SET evidence='{}'`.execute(database.db)).rejects.toThrow('dl31_registration_immutable');
  await expect(sql`TRUNCATE dl31_registration_receipts`.execute(database.db)).rejects.toThrow('dl31_registration_immutable');
});

it('checks the exact owner decision again before the receipt and permits a retry after interruption',async () => {
  const r = await fixture();
  let passes = 0;
  await expect(registerDl31(database.db,owner,r.digest,()=> ++passes === 1 ? r : {...r,digest:sha('new registry')}))
    .rejects.toThrow('owner_review_digest_changed');
  expect(await dl31ReceiptStatus(database.db)).toMatchObject({status:'not_registered'});
  await sql`UPDATE app_users SET is_active=false WHERE id=${owner}::uuid`.execute(database.db);
  await expect(registerDl31(database.db,owner,r.digest,()=>r)).rejects.toThrow('dl31_active_owner_required');
  await sql`UPDATE app_users SET is_active=true WHERE id=${owner}::uuid`.execute(database.db);
  expect(await registerDl31(database.db,owner,r.digest,()=>r)).toMatchObject({status:'registered'});
});

it.skipIf(!process.env.DL31_TEST_R4_INTAKE)('rechecks the restored r4 files at approval and before writing the receipt',async () => {
  const intake = process.env.DL31_TEST_R4_INTAKE!;
  const at = '2027-01-19T13:06:00.000Z';
  await clock(at);
  const directory = await mkdtemp(join(tmpdir(),'dl31-r4-approval-'));
  try {
    const privateName = 'pc2-dl31-private-exclusions-20261211-r4.json';
    const privatePath = join(directory,privateName);
    for (const name of [privateName,'pc2-dl31-union-20261211-r4.json','pc2-december-exposure-review-20261211.json']) {
      await copyFile(join(intake,name),join(directory,name));
    }
    const restore = () => copyFile(join(intake,privateName),privatePath);
    const substitute = () => copyFile('.tools/pc2-dl31-private-exclusions-20261211-r3.json',privatePath);
    const ids = Array.from({length:25},(_,index) => String(8000000+index));
    const schedule = await makeDl31SyntheticCapture(directory,ids);
    const args = pc2R4ReviewArgs([directory,await schedule.save()],directory);
    const prepare = (time: string) => prepareDl31OwnerReview(args,time);
    const approved = await prepare(at);
    expect(approved.status).toBe('awaiting_owner_review');
    const digest = approved.digest!;
    const registerCLI = () => spawnSync(process.execPath,[
      'tools/research/register-dl31.mjs','register-owner-approved',owner,digest,...args,
    ],{env:{...process.env,DATABASE_URL:database.url},encoding:'utf8',timeout:120_000});
    const counts = async () => (await sql`SELECT
      (SELECT count(*)::int FROM dl31_registration_plans) AS plans,
      (SELECT count(*)::int FROM dl31_registration_receipts) AS receipts`.execute(database.db)).rows[0];

    await substitute();
    const denied = registerCLI();
    expect(denied.error).toBeUndefined();
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain('private_exposure_changed');
    expect(await counts()).toEqual({plans:0,receipts:0});

    await restore();
    await expect(registerDl31(database.db,owner,digest,async (time: string) => {
      if ((await counts())?.plans === 1) await substitute();
      return prepare(time);
    })).rejects.toThrow('private_exposure_changed');
    expect(await counts()).toEqual({plans:1,receipts:0});

    await restore();
    const accepted = registerCLI();
    expect(accepted.error).toBeUndefined();
    expect(accepted.status,accepted.stderr).toBe(0);
    expect(JSON.parse(accepted.stdout)).toMatchObject({status:'registered',receiptSha256:digest,
      observedAt:at,collectionAllowed:false,activationAllowed:false});
    expect(await counts()).toEqual({plans:1,receipts:1});
  } finally { await rm(directory,{recursive:true,force:true}); }
},180_000);

it('rejects same-transaction observation, overlapping series and a receipt at first start',async () => {
  const r = await fixture();
  const insert = sql`INSERT INTO dl31_registration_plans(digest,owner_id,evidence,inventory_text)
    VALUES(${r.digest},${owner}::uuid,${JSON.stringify(r.evidence)},${r.inventoryText})`;
  const observe = sql`INSERT INTO dl31_registration_receipts(digest) VALUES(${r.digest})`;
  await expect(database.db.transaction().execute(async tx => {
    await insert.execute(tx);
    await observe.execute(tx);
  })).rejects.toThrow('dl31_commit_unobserved');
  const inventoryText = JSON.stringify({mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:['1']});
  const evidence = {...r.evidence,exclusionUnionSha256:sha(inventoryText)};
  const overlap = {...r,evidence,digest:sha(JSON.stringify(evidence)),inventoryText};
  await expect(registerDl31(database.db,owner,overlap.digest,()=>overlap)).rejects.toThrow('dl31_target_already_observed');
  await insert.execute(database.db);
  await clock(firstStart);
  await expect(observe.execute(database.db)).rejects.toThrow('dl31_registration_time_or_review_invalid');
  expect(await dl31ReceiptStatus(database.db)).toMatchObject({status:'not_registered'});
});

it('rechecks new local history after the plan was committed',async () => {
  const r = await fixture();
  let passes = 0;
  await expect(registerDl31(database.db,owner,r.digest,async () => {
    if (++passes === 2) {
      await sql`INSERT INTO teams(id,name) VALUES(11,'fixture A'),(22,'fixture B')`.execute(database.db);
      await sql`INSERT INTO series(team_a_id,team_b_id,provider,provider_series_id)
        VALUES(11,22,'opendota','12345')`.execute(database.db);
    }
    return r;
  })).rejects.toThrow('dl31_inventory_changed');
  expect(await dl31ReceiptStatus(database.db)).toMatchObject({status:'not_registered'});
});

it.skipIf(!process.env.DL31_TEST_R4_INTAKE)('persists and reads back the union with fresh PC exclusions',async () => {
  const intake = process.env.DL31_TEST_R4_INTAKE!;
  const at = '2027-01-19T13:06:00.000Z';
  await clock(at);
  const directory = await mkdtemp(join(tmpdir(),'dl31-fresh-exclusions-'));
  vi.stubEnv('RESEARCH_DATABASE_URL',database.url);
  try {
    const snapshot = await exposureSnapshot('draft-lab-review',{fixture:sha('synthetic DL31 registry')},
      {mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]});
    await sql`INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES(${sha(snapshot)},${snapshot})`
      .execute(database.db);
    const slots = Array.from({length:25},(_,index) => String(8000000+index));
    const schedule = await makeDl31SyntheticCapture(directory,slots);
    const scheduleArgs = [directory,await schedule.save()];
    const [candidate,pc1Path,,peer,peerSha] = pc2R4ReviewArgs([]);
    const baseline = await prepareDl31OwnerReview(pc2R4ReviewArgs(scheduleArgs,intake),at);
    expect(baseline.status).toBe('awaiting_owner_review');
    const extra = {
      mapIds:['9007199254741201'],
      openDotaSeriesIds:['9007199254740995'],
      pandaScoreMeetingIds:['8000040','8000041'],
    };
    const original = JSON.parse(baseline.inventoryText);
    const expected = Object.fromEntries(Object.entries(extra).map(([field,ids]) => {
      const previous: string[] = original[field];
      expect(ids.every(id => !previous.includes(id)),field+' fixture already present').toBe(true);
      return [field,[...previous,...ids].sort()];
    }));
    const expectedText = JSON.stringify(expected);
    const underlying = JSON.parse(await readFile(pc1Path,'utf8'));
    const updated = withSyntheticPcExposure(underlying,extra,baseline.evidence!.pcReviews.peer.capturedAt);
    const reportName = 'synthetic-fresh-exposure.json';
    const reportSha = await schedule.put(reportName,updated);
    const args = [...scheduleArgs,candidate,join(directory,reportName),reportSha,peer,peerSha,intake];
    const review = await prepareDl31OwnerReview(args,at);
    expect(review.status).toBe('awaiting_owner_review');
    expect(review.inventoryText).toBe(expectedText);
    expect(review.evidence!.exclusionUnionSha256).toBe(sha(expectedText));
    expect(review.evidence!.exclusionUnionSha256).not.toBe(baseline.evidence!.exclusionUnionSha256);

    const digest = review.digest!;
    const result = spawnSync(process.execPath,[
      'tools/research/register-dl31.mjs','register-owner-approved',owner,digest,...args,
    ],{env:{...process.env,DATABASE_URL:database.url},encoding:'utf8',timeout:120_000});
    expect(result.error).toBeUndefined();
    expect(result.status,result.stderr).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt).toMatchObject({status:'registered',receiptSha256:digest,observedAt:at,
      activationAllowed:false,collectionAllowed:false});

    const plans = await sql<{digest:string;inventory_text:string}>`SELECT digest,inventory_text FROM dl31_registration_plans`.execute(database.db);
    expect(plans.rows).toEqual([{digest,inventory_text:expectedText}]);
    const registration = await readDl31Registration(database.db,digest);
    expect(registration.inventory).toEqual(expected);
    expect(registration.evidence.exclusionUnionSha256).toBe(sha(expectedText));
    expect(registration.evidence.pcReviews.local.sha256).toBe(reportSha);
    expect(await dl31ReceiptStatus(database.db)).toEqual(receipt);

    const excludedMaps = [extra.mapIds[0]!, '9007199254741202'];
    const cleanMaps = ['9007199254741203','9007199254741204'];
    const scheduleReport = await readVerifiedDl31Report(directory,registration.evidence.scheduleSha256);
    const {native,shared,manifest,loadBody} = makeDl31SyntheticFinalObservation(scheduleReport,digest,[
      {meetingId:slots[0],valveNodeId:'555',mapIds:excludedMaps,openDotaSeriesId:'9900001'},
      {meetingId:slots[1],valveNodeId:'556',mapIds:cleanMaps,openDotaSeriesId:'9900002'},
    ]);
    const final = await reconcileDl31FinalSlots(registration,scheduleReport,native,shared,manifest,loadBody);
    expect(final.denominatorVerified).toBe(true);
    expect(final.playedMapCount).toBe(4);
    expect(final.exposure.registeredSha256).toBe(sha(expectedText));
    expect(final.slots[0]).toMatchObject({status:'excluded_whole_series',mapIds:excludedMaps,excluded:{
      registered:{mapIds:extra.mapIds,openDotaSeriesIds:[],pandaScoreMeetingIds:[]},
      shared:{mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]},
    }});
    expect(final.slots[1]).toMatchObject({status:'bound_native_series',mapIds:cleanMaps});

    const pinnedFinal = {...final,scheduleSha256:registration.evidence.scheduleSha256,
      firstArchiveSha256:sha('synthetic first archive'),valveManifestSha256:sha(JSON.stringify(native)),
      finalManifestSha256:sha(JSON.stringify(manifest))};
    const scope = prepareDl31EvaluationScope(pinnedFinal,sha(JSON.stringify(pinnedFinal)));
    expect(scope.playedMapIds).toEqual([...excludedMaps,...cleanMaps]);
    expect(scope.candidatesForFeaturePreparation).toEqual(cleanMaps);
    expect(scope.requiredExposure.mapIds).toEqual(excludedMaps);
    expect(scope.requiredExposure.seriesKeys).toEqual([JSON.stringify(['opendota','9900001'])]);
    expect(scope.evaluationAllowed).toBe(false);

    const {buildSyntheticDl31Cohort} = await import('../../../tests/fixtures/dl31-synthetic-cohort.mjs');
    const bundle = await buildSyntheticDl31Cohort(scope);
    expect(bundle.archive.targetMapIds).toEqual(cleanMaps);
    expect(bundle.cohort.syntheticOnly).toBe(true);
    expect(bundle.cohort.rows.map(({matchId,inDenominator,pairedEligible}:{
      matchId:string;inDenominator:boolean;pairedEligible:boolean
    })=>({matchId,inDenominator,pairedEligible}))).toEqual([
      ...excludedMaps.map(matchId=>({matchId,inDenominator:true,pairedEligible:false})),
      ...cleanMaps.map(matchId=>({matchId,inDenominator:true,pairedEligible:true})),
    ]);
    expect(bundle.cohort.rows.filter((row:{matchId:string})=>excludedMaps.includes(row.matchId))
      .every((row:{reasons:string[]})=>row.reasons.includes('EXPOSED_MAP_OR_SERIES'))).toBe(true);
    expect(bundle.features.rows.map((row:{matchId:string})=>row.matchId)).toEqual(cleanMaps);
    expect(bundle.labels.rows.map((row:{matchId:string})=>row.matchId)).toEqual(cleanMaps);
    expect(bindDl31EvaluationBundle(scope,bundle)).toMatchObject({
      playedMapCount:4,excludedPlayedMaps:2,pairedMaps:2,pairedCoverage:0.5,scoringPerformed:false,
    });

    // Apply the journal's reducer to this exact synthetic bundle.
    const policy = JSON.parse(await readFile('tools/research/player-hero-conditional-future-policy.json','utf8'));
    const artifactBytes = await readFile(policy.candidate.artifactPath);
    expect(sha(artifactBytes)).toBe(registration.evidence.manifest.candidateSha256);
    const {cohort,features,labels} = bundle;
    const score = spawnSync(process.env.DL31_PARITY_PYTHON ?? 'python',['-B','-c',[
      'import json, sys',
      'from dl31_assessment_metrics import reduce_bundle',
      'payload = json.load(sys.stdin)',
      'print(json.dumps(reduce_bundle(payload["bundle"], payload["artifact"]), allow_nan=False))',
    ].join('\n')],{
      cwd:'tools/research',env:{...process.env,PYTHONIOENCODING:'utf-8'},
      input:JSON.stringify({bundle:{cohort,features,labels},artifact:JSON.parse(artifactBytes.toString('utf8'))}),
      encoding:'utf8',timeout:90_000,maxBuffer:4*1024*1024,
    });
    expect(score.error).toBeUndefined();
    expect(score.status,score.stderr).toBe(0);
    const numerical = JSON.parse(score.stdout);
    expect(numerical).toMatchObject({
      status:'insufficient',counts:{verifiedProDenominator:4,pairedMaps:2,pairedSeries:1},
      scoringPerformed:true,coverage:0.5,pairedMapIds:cleanMaps,
      dataReasons:expect.arrayContaining(['COVERAGE_BELOW_0_80']),
      metrics:{H2_cal:{logLoss:expect.any(Number)}},
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(directory,{recursive:true,force:true});
  }
},180_000);

it('archives one exact response only for a committed receipt and the registered league',async () => {
  const plan = await fixture(), operationId = randomUUID();
  const request = {registrationSha256:plan.digest!,operationId};
  const start = Date.parse(firstStart)/1000;
  const bytes = JSON.stringify([
    {match_id:'9007199254740993',start_time:start,series_id:17,leagueid:200,radiant_win:true,duration:1900},
    {match_id:71,leagueid:201},
    {match_id:72,start_time:start+1,series_id:0},
  ],null,2)+'\n';
  let calls = 0;
  const run = (input = request) => collectDl31FirstLeague(database.db,input,{fetchProvider:async (url:URL) => {
    calls++;
    expect(url.href).toBe('https://api.opendota.com/api/leagues/200/matches');
    expect(await run()).toMatchObject({status:'inflight_outcome_unknown',operationId});
    return new Response(bytes);
  }});
  expect(await run()).toEqual({status:'registration_receipt_required'});
  await registerDl31(database.db,owner,plan.digest,()=>plan);
  expect(await run()).toEqual({status:'collection_window_closed'});
  await clock(firstStart);
  expect(await run({...request,registrationSha256:sha('incorrect')})).toEqual({status:'registration_receipt_required'});
  await expect(sql`INSERT INTO dl31_first_requests(registration_sha256,operation_id,endpoint)
    VALUES(${plan.digest},${operationId}::uuid,'/leagues/300/matches')`.execute(database.db))
    .rejects.toThrow('dl31_collection_receipt_required');
  const [a,b] = await Promise.all([run(),run()]);
  const saved = [a,b].find(item => item.status === 'archived');
  expect(saved).toMatchObject({status:'archived',operationId,httpStatus:200,validationCode:null,bodySha256:sha(bytes)});
  expect((await sql<{body:Buffer}>`SELECT body FROM dl31_first_responses`.execute(database.db)).rows[0]!.body.toString()).toBe(bytes);
  await clock('2027-02-02T00:00:00.000Z');
  expect(await run()).toEqual(saved);
  expect(await run({...request,operationId:randomUUID()})).toMatchObject({status:'operation_already_reserved',operationId});
  expect(calls).toBe(1);
  const directory = await mkdtemp(join(tmpdir(),'dl31-first-archive-test-'));
  try {
    const exported = await exportDl31FirstArchive(database.db,request,directory);
    expect(await readFile(join(exported.directory,'response.json'),'utf8')).toBe(bytes);
    const verified = await readDl31FirstArchive(exported.directory,exported.archiveSha256);
    expect(verified).toMatchObject({candidateCount:1,completeSeriesVerified:false,evaluationAllowed:false,maps:[
      {matchId:'71',status:'requires_scope_review',reasons:['LEAGUE_ENDPOINT_CONFLICT','START_UNKNOWN']},
      {matchId:'72',status:'requires_scope_review',reasons:['START_AFTER_OBSERVATION']},
      {matchId:'9007199254740993',status:'candidate',startedAt:firstStart,seriesId:'17'},
    ]});
    expect(JSON.stringify(verified)).not.toMatch(/radiant_win|duration/);
    await expect(readDl31FirstArchive(exported.directory,sha('wrong manifest'))).rejects.toThrow('discovery_file_sha_mismatch');
    const manifestPath = join(exported.directory,'archive.json');
    const originalManifest = await readFile(manifestPath,'utf8');
    await writeFile(manifestPath,originalManifest+' ');
    await expect(readDl31FirstArchive(exported.directory,exported.archiveSha256)).rejects.toThrow('discovery_file_sha_mismatch');
    await writeFile(manifestPath,originalManifest);
    await writeFile(join(exported.directory,'response.json'),bytes+' ');
    await expect(readDl31FirstArchive(exported.directory,exported.archiveSha256)).rejects.toThrow('discovery_file_sha_mismatch');
  } finally { await rm(directory,{recursive:true,force:true}); }
  await expect(sql`DELETE FROM dl31_first_responses`.execute(database.db)).rejects.toThrow('dl31_collection_immutable');
});

it('retains the reservation after an interrupted response write and refuses a duplicate network request',async () => {
  const plan = await fixture();
  await registerDl31(database.db,owner,plan.digest,()=>plan);
  await clock('2027-02-02T00:00:00.000Z');
  const request = {registrationSha256:plan.digest!,operationId:randomUUID()};
  let calls = 0;
  const run = () => collectDl31FirstLeague(database.db,request,{fetchProvider:async () => {
    calls++;
    return new Response('[]');
  }});
  expect(await run()).toEqual({status:'collection_window_closed'});
  await clock(firstStart);
  await sql`CREATE FUNCTION reject_fixture_response() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture_response_write_failed'; END; $$`.execute(database.db);
  await sql`CREATE TRIGGER reject_fixture_response BEFORE INSERT ON dl31_first_responses
    FOR EACH ROW EXECUTE FUNCTION reject_fixture_response()`.execute(database.db);
  await expect(run()).rejects.toThrow('fixture_response_write_failed');
  await sql`DROP TRIGGER reject_fixture_response ON dl31_first_responses`.execute(database.db);
  expect(await run()).toMatchObject({status:'inflight_outcome_unknown',operationId:request.operationId});
  expect(calls).toBe(1);
});

function assessment(...args: string[]) {
  const command = fileURLToPath(new URL('../../../tools/research/check-dl31-assessment.mjs',import.meta.url));
  const result = spawnSync(process.execPath,[command,...args],{
    env:{...process.env,DATABASE_URL:database.url},encoding:'utf8',timeout:180000,maxBuffer:40*1024*1024
  });
  expect(result.error).toBeUndefined();
  return {code:result.status,body:JSON.parse(result.stdout || result.stderr)};
}

async function reservationFixture() {
  const r=await fixture();
  await registerDl31(database.db,owner,r.digest,()=>r);
  const checkedAt='2027-02-09T00:00:00.000Z';
  await clock(checkedAt);
  const {candidateSha256,environmentSha256}=r.evidence!.manifest;
  // Synthetic stand-in for the in-process verifier result, used only to exercise the journal in the disposable DB.
  return {status:'registered_inputs_verified',syntheticOnly:false,checkedAt,registrationSha256:r.digest,
    reportSha256:sha('fixture report'),bundleSha256:sha('fixture bundle'),candidateSha256,environmentSha256};
}

it('reserves once under contention and recovers the committed receipt after losing the reply',async()=>{
  const input=await reservationFixture();
  const reserve=()=>reserveVerifiedAssessment(database.db,input);
  await expect(reserveVerifiedAssessment(database.db,{...input,syntheticOnly:true})).rejects.toThrow('dl31_verified_package_required');
  await expect(reserveVerifiedAssessment(database.db,{...input,checkedAt:beforeStart})).rejects.toThrow('reservation_clock_mismatch');
  await expect(reserveVerifiedAssessment(database.db,{...input,candidateSha256:sha('other')})).rejects.toThrow('reservation_manifest_mismatch');
  const receipts=await Promise.all([reserve(),reserve(),reserve()]);
  expect(receipts.filter(x=>x.status==='assessment_reserved')).toHaveLength(1);
  expect(receipts.filter(x=>x.status==='assessment_already_reserved')).toHaveLength(2);
  expect(new Set(receipts.map(x=>x.runId)).size).toBe(1);
  const retry=(report:string,bundle:string)=>assessment('reserve','removed-report',report,'removed-directory',bundle);
  expect(retry(input.reportSha256,input.bundleSha256)).toMatchObject({code:0,body:{...receipts[0],status:'assessment_already_reserved'}});
  for (const [report,bundle] of [[input.reportSha256,sha('changed bundle')],[sha('changed report'),input.bundleSha256]]) {
    expect(retry(report!,bundle!)).toMatchObject({code:1,body:{reason:'dl31_assessment_reservation_conflict'}});
  }
  await expect(sql`DELETE FROM dl31_assessment_reservations`.execute(database.db)).rejects.toThrow('reservation_immutable');
  await expect(sql`UPDATE dl31_assessment_reservations SET bundle_sha256=${sha('changed')}`.execute(database.db)).rejects.toThrow('reservation_immutable');
  await expect(sql`TRUNCATE dl31_assessment_reservations CASCADE`.execute(database.db)).rejects.toThrow(/_immutable/);
  expect((await sql`SELECT run_id FROM dl31_assessment_reservations`.execute(database.db)).rows).toHaveLength(1);
});

it('retries a rolled-back reservation and prevents concurrent competing packages from sharing a run',async()=>{
  const input=await reservationFixture();
  await sql`CREATE FUNCTION interrupt_dl31_fixture() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture_interrupted'; END $$`.execute(database.db);
  await sql`CREATE TRIGGER interrupt_fixture AFTER INSERT ON dl31_assessment_reservations
    FOR EACH ROW EXECUTE FUNCTION interrupt_dl31_fixture()`.execute(database.db);
  await expect(reserveVerifiedAssessment(database.db,input)).rejects.toThrow('fixture_interrupted');
  expect((await sql`SELECT run_id FROM dl31_assessment_reservations`.execute(database.db)).rows).toHaveLength(0);
  await sql`DROP TRIGGER interrupt_fixture ON dl31_assessment_reservations`.execute(database.db);
  const results=await Promise.allSettled([input,{...input,bundleSha256:sha('second fixture')}]
    .map(candidate=>reserveVerifiedAssessment(database.db,candidate)));
  expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect(results.find(x=>x.status==='rejected')?.reason.message).toBe('dl31_assessment_reservation_conflict');
});

it('reads DL31 admission from the database clock and committed owner receipt in a read-only transaction',async () => {
  const run = (...args: string[])=>assessment('status',...args);
  const due = '2027-02-09T00:00:00.000Z', early = '2027-02-08T23:59:59.999Z';
  const closed = {evaluationAllowed:false,scoringPerformed:false};
  expect(assessment('execution-status',randomUUID())).toMatchObject({code:2,body:{status:'assessment_reservation_missing'}});
  expect(assessment('reserve','unread-report',sha('report'),'unread-bundle',sha('bundle')))
    .toMatchObject({code:2,body:{...closed,status:'registration_required'}});
  expect(run()).toMatchObject({code:2,body:{...closed,status:'registration_required',registrationSha256:null,checkedAt:beforeStart}});
  const r = await fixture();
  await sql`INSERT INTO dl31_registration_plans(digest,owner_id,evidence,inventory_text)
    VALUES(${r.digest},${owner}::uuid,${JSON.stringify(r.evidence)},${r.inventoryText})`.execute(database.db);
  expect(run()).toMatchObject({code:2,body:{status:'registration_required',registrationSha256:null}});
  await registerDl31(database.db,owner,r.digest,()=>r);
  await sql`CREATE OR REPLACE FUNCTION conditional_real_registration_clock() RETURNS timestamptz LANGUAGE plpgsql VOLATILE
    AS $$ BEGIN
      IF current_setting('transaction_read_only') <> 'on' THEN RAISE EXCEPTION 'expected_read_only'; END IF;
      IF current_setting('transaction_isolation') <> 'repeatable read' THEN RAISE EXCEPTION 'expected_stable_snapshot'; END IF;
      RETURN '2027-02-08T23:59:59.999Z'::timestamptz;
    END $$`.execute(database.db);
  expect(run(due)).toMatchObject({code:1,body:{status:'assessment_blocked'}});
  expect(run()).toMatchObject({code:2,body:{...closed,status:'assessment_not_due',checkedAt:early,registrationSha256:r.digest}});
  await clock(due);
  expect(run()).toMatchObject({code:0,body:{...closed,status:'assessment_due',checkedAt:due,registrationSha256:r.digest}});
  await sql`UPDATE app_users SET is_active=false WHERE id=${owner}::uuid`.execute(database.db);
  expect(run()).toMatchObject({code:1,body:{status:'assessment_blocked'}});
});

it('verifies package pins only after the database deadline and rejects rehearsal data or another registration',async () => {
  const dir=await mkdtemp(join(tmpdir(),'dl31-package-'));
  try {
    const report=join(dir,'report.json'), manifest=join(dir,'manifest.json');
    const check=(reportSha: string,bundleSha: string)=>assessment('verify',report,reportSha,dir,bundleSha);
    const r=await fixture();
    expect(check(sha('missing'),sha('missing'))).toMatchObject({code:2,body:{status:'registration_required'}});
    await registerDl31(database.db,owner,r.digest,()=>r);
    await clock('2027-02-08T23:59:59.999Z');
    expect(check(sha('missing'),sha('missing'))).toMatchObject({code:2,body:{status:'assessment_not_due'}});
    await clock('2027-02-09T00:00:00.000Z');
    const evidence=r.evidence!;
    const reportText=JSON.stringify({format:'dl31-final-slot-reconciliation-v1',receiptSha256:r.digest,
      leagueId:evidence.openDotaLeagueId,denominatorVerified:true,playedMapCount:0,missingStages:[],
      unregisteredPandaScoreMeetings:[],unboundValveNodes:[],unmatchedFirstArchiveMapIds:[],
      slots:evidence.slots.map((slot:{slot:string;matchId:string})=>({slot:slot.slot,pandaScoreMeetingId:slot.matchId,
        bestOf:3,mapIds:[],valveNodeId:null,openDotaSeriesId:null,membershipConfirmed:false,technicalNoMaps:true,status:'technical_no_maps',reasons:[]})),
      firstArchiveSha256:sha('first'),valveManifestSha256:sha('valve'),scheduleSha256:evidence.scheduleSha256,
      finalManifestSha256:sha('final'),exposure:{registeredSha256:evidence.exclusionUnionSha256,
        shared:{inventorySha256:sha('inventory'),revisions:[sha('revision')],observedAt:'2027-02-03T00:00:00.000Z'}},evaluationAllowed:false});
    const bundle={format:'conditional-evaluation-files-v1',syntheticOnly:true,
      candidate:{sha256:evidence.manifest.candidateSha256},policySha256:evidence.manifest.policySha256};
    await writeFile(report,reportText);
    await writeFile(manifest,JSON.stringify(bundle));
    const reject=(actual:ReturnType<typeof check>,reason:string)=>
      expect(actual).toMatchObject({code:1,body:{status:'assessment_blocked',reason}});
    reject(check(sha(reportText),sha('other bundle')),'discovery_file_sha_mismatch');
    reject(check(sha(reportText),sha(JSON.stringify(bundle))),'dl31_real_bundle_required');
    reject(assessment('reserve',report,sha(reportText),dir,sha(JSON.stringify(bundle))),'dl31_real_bundle_required');
    expect((await sql`SELECT run_id FROM dl31_assessment_reservations`.execute(database.db)).rows).toHaveLength(0);
    const manifestText=JSON.stringify({...bundle,syntheticOnly:false});
    await writeFile(manifest,manifestText);
    reject(check(sha(reportText+' '),sha(manifestText)),'discovery_file_sha_mismatch');
    const other=JSON.stringify({...JSON.parse(reportText),receiptSha256:sha('other receipt')});
    await writeFile(report,other);
    reject(check(sha(other),sha(manifestText)),'dl31_detail_registration_scope_mismatch');
    await writeFile(report,reportText);
    const changed=JSON.stringify({...bundle,syntheticOnly:false,candidate:{sha256:sha('other candidate')}});
    await writeFile(manifest,changed);
    reject(check(sha(reportText),sha(changed)),'dl31_assessment_bundle_model_mismatch');
    if (process.env.DL31_REHEARSE_ADMISSION==='1') {
      await writeFile(manifest,manifestText);
      expect(check(sha(reportText),sha(manifestText))).toMatchObject({code:1,body:{status:'assessment_blocked',
        reason:expect.stringMatching(/^dl31_assessment_(environmentSha256|code)_mismatch$/)}});
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
},60000);

it.skipIf(!process.env.DL31_TEST_BUNDLE_DIR)('stores the H2 numerical report byte-for-byte from a complete synthetic registered package',async()=>{
  const dir=process.env.DL31_TEST_BUNDLE_DIR!;
  const {registration}=JSON.parse(await readFile(join(dir,'synthetic-receipt.json'),'utf8'));
  const reportPath=join(dir,'report.json'),bundleDir=join(dir,'bundle');
  const reportSha=sha(await readFile(reportPath)),bundleSha=sha(await readFile(join(bundleDir,'manifest.json')));
  const evidence=registration.evidence;
  expect(registration.inventory,'Generate the test bundle with DL31_TEST_SQL_SLOTS=1').toBeDefined();
  expect(Date.parse(registration.registeredAt)).toBeGreaterThanOrEqual(Date.parse(evidence.scheduleCheckedAt));
  expect(Date.parse(registration.registeredAt)).toBeLessThan(Date.parse(evidence.firstScheduledAt));
  await clock(registration.registeredAt);
  await registerDl31(database.db,owner,registration.receiptSha256,()=>({status:'awaiting_owner_review',
    digest:registration.receiptSha256,evidence,inventoryText:JSON.stringify(registration.inventory)}));
  const deadline='2027-02-09T00:00:00.000Z';
  await clock(deadline);
  // Seed the reservation only in this disposable database. Production reserve rejects synthetic packages.
  const {rows:[reservation]}=await sql<{run_id:string}>`INSERT INTO dl31_assessment_reservations
    (registration_sha256,report_sha256,bundle_sha256,candidate_sha256,environment_sha256,checked_at)
    VALUES(${registration.receiptSha256},${reportSha},${bundleSha},${evidence.manifest.candidateSha256},
      ${evidence.manifest.environmentSha256},${deadline}) RETURNING run_id`.execute(database.db);
  const runId=reservation!.run_id, startedAt='2027-02-09T00:02:00.000Z';
  await clock('2027-02-08T23:59:59.999Z');
  expect(assessment('execute-run',runId,'absent-report',reportSha,'absent-bundle',bundleSha))
    .toMatchObject({code:2,body:{status:'assessment_not_due'}});
  await clock(startedAt);
  expect(assessment('execute-run',runId,reportPath,reportSha,bundleDir,bundleSha))
    .toMatchObject({code:1,body:{reason:'dl31_real_bundle_required'}});
  expect(assessment('execute-run',runId,reportPath,reportSha,bundleDir,bundleSha,startedAt))
    .toMatchObject({code:1,body:{reason:'dl31_run_arguments_required'}});
  expect(assessment('rehearse-run',runId,reportPath,reportSha,bundleDir,sha('changed bundle')))
    .toMatchObject({code:1,body:{reason:'dl31_execution_inputs_changed'}});
  expect(assessment('execution-status',runId).body.status).toBe('assessment_reserved');
  const archivePath=join(dir,'standalone-'+runId+'.json');
  const baseline=spawnSync(process.execPath,['tools/research/rehearse-dl31-score.mjs',reportPath,reportSha,bundleDir,bundleSha,archivePath],
    {encoding:'utf8',timeout:180000});
  expect(baseline.status,baseline.stderr).toBe(0);
  const reference=JSON.parse(await readFile(archivePath,'utf8'));
  expect(reference.h2Parity).toMatchObject({maps:2,comparisons:4});
  const expected=JSON.stringify(reference.report,null,2)+'\n';
  const saved=assessment('rehearse-run',runId,reportPath,reportSha,bundleDir,bundleSha);
  expect(saved.code,JSON.stringify(saved.body)).toBe(0);
  expect(assessment('execute-run',runId,reportPath,reportSha,bundleDir,bundleSha))
    .toMatchObject({code:1,body:{reason:'dl31_execution_mode_changed'}});
  expect(saved.body).toMatchObject({runId,status:'assessment_result_saved',syntheticOnly:true,startedAt,resultSha256:sha(expected)});
  expect(assessment('rehearse-run',runId,'absent-report',reportSha,'absent-bundle',bundleSha)).toEqual(saved);
  const stored=assessment('execution-result',runId);
  expect(stored.code).toBe(0);
  expect(stored.body.reportText).toBe(expected);
  expect(JSON.parse(stored.body.reportText)).toMatchObject({
    status:'insufficient',syntheticOnly:true,counts:{pairedMaps:2,verifiedProDenominator:3},
    scoringPerformed:true,coverage:2/3,dataReasons:expect.arrayContaining(['COVERAGE_BELOW_0_80']),
    metrics:{H2_cal:{logLoss:expect.any(Number)}},
    independentTestCompleted:false,releaseGatePassed:false,activationAllowed:false,deployable:false,
  });
  if (process.env.DL31_KEEP_SYNTHETIC_BUNDLE==='1') {
    const reportFile=join(dir,'journal-'+runId+'.json');
    await writeFile(reportFile,stored.body.reportText,{flag:'wx'});
    await writeFile(join(dir,'comparison-'+runId+'.json'),JSON.stringify({runId,registeredAt:registration.registeredAt,startedAt,
      bundleSha,reportSha,reportFile,standalone:archivePath,resultSha256:saved.body.resultSha256,identical:true,
      h2Parity:reference.h2Parity,counts:reference.report.counts},null,2)+'\n',{flag:'wx'});
    console.log('H2 journal result:',reportFile,saved.body.resultSha256);
  }
},360000);

async function executionFixture() {
  const verification=await reservationFixture();
  const {runId}=await reserveVerifiedAssessment(database.db,verification);
  const verified={...verification,status:'synthetic_inputs_verified',syntheticOnly:true};
  const score=()=>JSON.stringify({format:'conditional-future-evaluation-report-v1',status:'insufficient',syntheticOnly:true,
    deployable:false,activationAllowed:false,metrics:{brier:(1-0.75)**2}},null,2)+'\n';
  return {runId,verified,score};
}

it('commits the start before computing, then returns one immutable numerical report on retry',async()=>{
  const {runId,verified,score}=await executionFixture();
  expect(assessment('execution-result',runId)).toMatchObject({code:2,body:{status:'assessment_reserved',resultSha256:null}});
  const entered=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  let calls=0;
  const compute=async()=>{ calls++; entered.resolve(); await finish.promise; return score(); };
  await expect(executeDl31Assessment(database.db,runId,{...verified,bundleSha256:sha('other')},compute))
    .rejects.toThrow('dl31_execution_inputs_changed');
  const first=executeDl31Assessment(database.db,runId,verified,compute);
  try {
    await Promise.race([entered.promise,first]);
    const contenders=await Promise.all([1,2].map(()=>executeDl31Assessment(database.db,runId,verified,compute)));
    expect(contenders.map(row=>row.status)).toEqual(['assessment_started_result_unknown','assessment_started_result_unknown']);
  } finally { finish.resolve(); }
  const saved=await first;
  const report=score();
  expect(saved).toMatchObject({runId,status:'assessment_result_saved',syntheticOnly:true,resultSha256:sha(report)});
  expect(await executeDl31Assessment(database.db,runId,verified,compute)).toEqual(saved);
  expect(calls).toBe(1);
  const fetched=assessment('execution-result',runId);
  expect(fetched).toMatchObject({code:0,body:{...saved,reportText:report}});
  if (process.env.DL31_KEEP_SYNTHETIC_BUNDLE==='1') {
    const path=new URL('../../../.tools/dl31-execution-'+runId+'.json',import.meta.url);
    await writeFile(path,fetched.body.reportText,{flag:'wx'});
    expect(sha(await readFile(path))).toBe(saved.resultSha256);
    console.log('Synthetic result saved:',fileURLToPath(path),saved.resultSha256);
  }
  expect(assessment('execution-status',runId).body).not.toHaveProperty('reportText');
  await expect(sql`INSERT INTO dl31_assessment_results(run_id,report_text) VALUES(${runId},${report})`
    .execute(database.db)).rejects.toThrow(/duplicate key/);
  for (const name of ['dl31_assessment_results','dl31_assessment_starts']) {
    await expect(sql`DELETE FROM ${sql.id(name)}`.execute(database.db)).rejects.toThrow('dl31_execution_immutable');
    await expect(sql`UPDATE ${sql.id(name)} SET run_id=run_id`.execute(database.db)).rejects.toThrow('dl31_execution_immutable');
    await expect(sql`TRUNCATE ${sql.id(name)} CASCADE`.execute(database.db)).rejects.toThrow('dl31_execution_immutable');
  }
});

it('keeps the start after a result write fails and never invokes the scorer again',async()=>{
  const {runId,verified,score}=await executionFixture();
  await sql`CREATE FUNCTION interrupt_dl31_result() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture_result_interrupted'; END $$`.execute(database.db);
  await sql`CREATE TRIGGER interrupt_fixture AFTER INSERT ON dl31_assessment_results
    FOR EACH ROW EXECUTE FUNCTION interrupt_dl31_result()`.execute(database.db);
  let calls=0;
  const compute=async()=>{ calls++; return score(); };
  await expect(executeDl31Assessment(database.db,runId,verified,compute)).rejects.toThrow('fixture_result_interrupted');
  await sql`DROP TRIGGER interrupt_fixture ON dl31_assessment_results`.execute(database.db);
  expect(await executeDl31Assessment(database.db,runId,verified,compute)).toMatchObject({status:'assessment_started_result_unknown',resultSha256:null});
  expect(assessment('execution-result',runId)).toMatchObject({code:2,body:{status:'assessment_started_result_unknown',savedAt:null}});
  expect(calls).toBe(1);
});

it('allows retry before a start commits and rejects a report with the wrong source mode',async()=>{
  const {runId,verified,score}=await executionFixture();
  await expect(database.db.transaction().execute(async tx=>{
    await sql`INSERT INTO dl31_assessment_starts(run_id,synthetic_only) VALUES(${runId},true)`.execute(tx);
    await sql`INSERT INTO dl31_assessment_results(run_id,report_text) VALUES(${runId},${score()})`.execute(tx);
  })).rejects.toThrow('dl31_execution_start_unconfirmed');
  expect(assessment('execution-status',runId)).toMatchObject({code:0,body:{status:'assessment_reserved',startedAt:null}});
  await expect(executeDl31Assessment(database.db,runId,verified,()=>JSON.stringify({...JSON.parse(score()),syntheticOnly:false})))
    .rejects.toThrow('dl31_execution_report_invalid');
  expect(assessment('execution-result',runId)).toMatchObject({code:2,body:{status:'assessment_started_result_unknown',resultSha256:null}});
});
