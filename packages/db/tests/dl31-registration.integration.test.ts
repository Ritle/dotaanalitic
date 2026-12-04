import {randomUUID} from 'node:crypto';
import {collectDl31FirstLeague} from '../../../tools/research/dl31-first-collection.mjs';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {exportDl31FirstArchive} from '../../../tools/research/export-dl31-first-archive.mjs';
import {readDl31FirstArchive} from '../../../tools/research/verify-dl31-first-archive.mjs';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {requiredRegistrationCode} from '../../../tools/research/conditional-registration.mjs';
import {sha} from '../../../tools/research/exposure-ledger-core.mjs';
import {reviewDl31Registration} from '../../../tools/research/prepare-dl31-registration.mjs';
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
