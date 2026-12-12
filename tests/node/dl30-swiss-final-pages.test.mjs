import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {test} from 'node:test';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {captureSwissFinalPages,withSwissFinalRefreshSlot} from '../../tools/research/capture-dl30-swiss-final-pages.mjs';
import {reconcileSwissPlayedMaps} from '../../tools/research/review-dl30-swiss-played-maps.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {freezeSwissReplayScope,replaySwissScheduleScope,reviewSwissScheduleArchive} from '../../tools/research/review-dl30-swiss-schedule-archive.mjs';
import {swissFinalArchiveRegistry} from '../../tools/research/swiss-final-archive-registry.mjs';

const receiptSha=sha('synthetic DL30 Swiss receipt');
const closedAt='2026-12-09T00:00:00.000Z';
const start='2026-12-04T11:00:00.000Z';
const teams=[11,22].map(id=>({type:'Team',opponent:{id,name:null}}));

function row(stageId,status) {
  return {id:Number(stageId),tournament_id:Number(stageId),serie_id:700,league_id:4125,videogame:{slug:'dota-2'},
    status,name:null,opponents:teams,number_of_games:3,match_type:'best_of',forfeit:false,scheduled_at:start,games:[]};
}

function finishedRow(stageId) {
  const end='2026-12-04T12:30:00.000Z';
  return {...row(stageId,'finished'),begin_at:start,end_at:end,draw:false,game_advantage:null,
    winner_id:11,winner_type:'Team',results:[{team_id:11,score:2},{team_id:22,score:0}],
    games:[0,1].map(index=>({id:900+index,match_id:Number(stageId),position:index+1,status:'finished',finished:true,
      forfeit:false,begin_at:index?'2026-12-04T12:00:00.000Z':start,
      end_at:index?end:'2026-12-04T11:30:00.000Z',winner:{id:11,type:'Team'},dota_match_id:500+index}))};
}

async function fixture(t,receipt=receiptSha) {
  const directory=await mkdtemp(join(tmpdir(),'dl30-swiss-final-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const stages=['701','702','703'].map((id,index)=>({id,round:index+1}));
  const scope={receiptSha256:receipt,pandaScoreEditionId:'700',status:'swiss_schedule_archive_reviewed',
    window:{fromInclusive:'2026-12-01T00:00:00.000Z',untilExclusive:closedAt},observedAt:closedAt,
    firstSeriesStartLowerBound:'2026-12-02T00:00:00.000Z',stages,matches:stages.map(({id,round})=>({matchId:id,
      round,roundConflict:false,observations:[{stageId:id,scheduledAt:start,teamIds:['11','22']}]}))};
  const pages=new Map([['701',[row('701','canceled')]],['702',[row('702','postponed')]],['703',[]]]);
  const calls=[],quota=[];
  const options={readScope:async()=>scope,readTime:async()=>scope.observedAt,apiToken:'synthetic-secret',
    budget:{beforeRequest:async()=>quota.push('claim'),observe:async (status,retryAfterMs)=>quota.push({status,retryAfterMs})},
    fetcher:async url=>{
      const stageId=url.pathname.split('/')[2];
      calls.push(stageId);
      const body=pages.get(stageId);
      if (body===null) return new Response(null,{status:429,headers:{'retry-after':'60'}});
      return Response.json(body,{headers:{'x-page':'1','x-per-page':'100','x-total':String(body.length)}});
    }};
  const capture=(refreshFrom,override={})=>captureSwissFinalPages(receipt,directory,{
    ...options,refreshFrom,withRefreshSlot:(_parent,action)=>action(),...override});
  const review=manifest=>reconcileSwissPlayedMaps(scope,manifest,digest=>readFile(join(directory,digest+'.json')));
  return {directory,scope,pages,calls,quota,capture,review};
}

const ref=result=>({manifestName:basename(result.manifestPath),manifestSha256:result.manifestSha256});

test('registry-only capture stops without transport when the requested archive has not been published',async t=>{
  const f=await fixture(t);
  const found=[];
  const registry={mode:'restore',find:async (...key)=>{found.push(key);return null;}};
  const result=await f.capture(undefined,{registry});
  assert.equal(result.status,'swiss_final_archive_registry_pending');
  assert.deepEqual(found,[[receiptSha,null]]);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.quota,[]);
  assert.deepEqual(await readdir(f.directory),[]);
});

test('registry restore checks every page digest before exposing a local manifest',async t=>{
  const first=await fixture(t),second=await fixture(t);
  const original=await first.capture();
  const manifest=await readFile(original.manifestPath);
  const registry={mode:'restore',find:async()=>original.manifestSha256,
    read:async digest=>digest===original.manifestSha256 ? manifest : Buffer.from('[]')};
  await assert.rejects(second.capture(undefined,{registry}),/swiss_final_registry_artifact_changed/);
  assert.deepEqual(await readdir(second.directory),[]);
  assert.deepEqual(second.calls,[]);
  assert.deepEqual(second.quota,[]);
});

async function seedSwissCollector(db) {
  const proposalSha256=sha(await readFile(new URL('../../tools/research/player-hero-dl30-swiss-proposal.json',import.meta.url)));
  const stages=['701','702','703'].map((id,index)=>({id,round:index+1}));
  const evidence=JSON.stringify({format:'dl30-swiss-receipt-input-v1',proposalSha256,
    packageSha256:'51183190a4710947b1135167fe52dc1c6eb0f30aca21d1c30a0fc97b53c6bd1f',
    binding:{openDotaLeagueId:'20635',pandaScoreEditionId:'700',stages},firstSeriesStartLowerBound:'2026-12-02T00:00:00.000Z'});
  const receipt=sha(evidence);
  await sql`CREATE FUNCTION conditional_real_registration_clock() RETURNS timestamptz LANGUAGE sql
    AS $$ SELECT '2026-12-09T01:00:00Z'::timestamptz $$`.execute(db);
  await sql`CREATE TABLE app_users(id text, is_active boolean, account_role text)`.execute(db);
  await sql`CREATE TABLE dl30_protocol_choice(singleton boolean, protocol text, owner_user_id text, proposal_sha256 text)`.execute(db);
  await sql`CREATE TABLE dl30_swiss_plans(digest text, evidence text, owner_id text)`.execute(db);
  await sql`CREATE TABLE dl30_swiss_receipts(singleton boolean, digest text, observed_at timestamptz)`.execute(db);
  await sql`CREATE TABLE dl30_swiss_schedule_requests(operation_id uuid, receipt_digest text, stage_id text,
    reserved_at timestamptz)`.execute(db);
  await sql`CREATE TABLE dl30_swiss_schedule_responses(operation_id uuid, observed_at timestamptz, http_status int,
    page_headers jsonb, body bytea, body_sha256 text, failure text)`.execute(db);
  await sql`INSERT INTO app_users VALUES ('owner',true,'owner')`.execute(db);
  await sql`INSERT INTO dl30_protocol_choice VALUES (true,'swiss_stage','owner',${proposalSha256})`.execute(db);
  await sql`INSERT INTO dl30_swiss_plans VALUES (${receipt},${evidence},'owner')`.execute(db);
  await sql`INSERT INTO dl30_swiss_receipts VALUES (true,${receipt},'2026-11-30T12:00:00Z')`.execute(db);
  for (const stage of stages) {
    const operationId=randomUUID();
    const body=Buffer.from(JSON.stringify([row(stage.id,'not_started')]));
    const headers=JSON.stringify({page:'1',perPage:'100',total:'1',hasNext:false});
    await sql`INSERT INTO dl30_swiss_schedule_requests VALUES (${operationId}::uuid,${receipt},${stage.id},'2026-12-03T11:00:00Z')`.execute(db);
    await sql`INSERT INTO dl30_swiss_schedule_responses VALUES (${operationId}::uuid,'2026-12-03T11:01:00Z',200,
      ${headers}::jsonb,${body},${sha(body)},NULL)`.execute(db);
  }
  return receipt;
}

test('another operator restores and verifies exact revisions using only the registry database',{
  skip:!process.env.H2_TEST_DATABASE_URL
},async t=>{
  const url=new URL(process.env.H2_TEST_DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname),'expected_local_test_database');
  const admin=createDatabase(url.toString());
  const dbName='swiss_registry_test_'+randomUUID().replaceAll('-','');
  let created=false,writer,reader;
  try {
    await sql.raw('CREATE DATABASE '+dbName).execute(admin);
    created=true;
    url.pathname='/'+dbName;
    writer=createDatabase(url.toString());
    reader=createDatabase(url.toString());
    await sql`CREATE TABLE public.research_artifacts(sha256 text PRIMARY KEY, body bytea NOT NULL,
      CHECK (sha256 = encode(sha256(body), 'hex')))`.execute(writer);
    const receipt=await seedSwissCollector(writer);
    const shared=swissFinalArchiveRegistry(writer,'share');
    const readOnly=swissFinalArchiveRegistry(reader,'restore');
    const first=await fixture(t,receipt),second=await fixture(t,receipt);
    const collector={registry:shared,readScope:()=>reviewSwissScheduleArchive(writer,receipt)};
    const autonomous={...collector,readReplayEvidence:(key,digest)=>freezeSwissReplayScope(writer,key,digest)};
    const initial=await first.capture(undefined,collector);
    const restore={registry:readOnly,readScope:undefined};
    assert.equal((await second.capture(undefined,restore)).status,'swiss_final_replay_scope_pending');
    assert.deepEqual(await readdir(second.directory),[]);
    const frozen=await freezeSwissReplayScope(writer,receipt,initial.manifestSha256);
    assert.equal(frozen.evidence.operations.length,3);
    const mustNotLoad=()=>assert.fail('provider bytes read with invalid replay scope');
    await assert.rejects(replaySwissScheduleScope({...frozen.evidence,receiptEvidence:'{}'},receipt,
      initial.manifestSha256,mustNotLoad),/swiss_receipt_digest_mismatch/);
    const [operation]=frozen.evidence.operations;
    const late={...frozen.evidence,operations:[{...operation,observedAt:closedAt}]};
    await assert.rejects(replaySwissScheduleScope(late,receipt,initial.manifestSha256,mustNotLoad),
      /invalid_swiss_replay_operation_clock/);
    assert.equal((await first.capture(undefined,autonomous)).manifestSha256,initial.manifestSha256);
    first.scope.observedAt=second.scope.observedAt='2026-12-09T01:00:00.000Z';
    first.pages.set('702',[finishedRow('702')]);
    first.pages.set('703',[row('703','canceled')]);
    const refreshed=await first.capture(ref(initial),autonomous);
    assert.deepEqual(first.calls,['701','702','703','702','703']);

    await t.test('resumes after interrupted predraft and final page downloads',async resumeTest=>{
      const resumed=await fixture(resumeTest,receipt);
      const replay=await freezeSwissReplayScope(writer,receipt,refreshed.manifestSha256);
      const predraft=replay.evidence.operations.map(({bodySha256})=>bodySha256);
      const original=JSON.parse(await readFile(refreshed.manifestPath));
      const final=original.pages.map(({bodySha256})=>bodySha256);
      const allPages=new Set([...predraft,...final]);
      assert.equal(allPages.size,predraft.length+final.length);
      let interruptedPage;
      const reads=[];
      const network={...readOnly,async read(digest) {
        if (allPages.has(digest)) reads.push(digest);
        if (digest===interruptedPage) throw new Error('test_registry_disconnect');
        return readOnly.read(digest);
      }};
      const restoreWithInterruptions=()=>resumed.capture(ref(initial),{...restore,registry:network});
      const pageFiles=keys=>keys.map(key=>key+'.json').sort();

      interruptedPage=predraft[1];
      await assert.rejects(restoreWithInterruptions(),/test_registry_disconnect/);
      assert.deepEqual(reads.splice(0),predraft.slice(0,2));
      assert.deepEqual(await readdir(resumed.directory),pageFiles(predraft.slice(0,1)));

      interruptedPage=final[1];
      await assert.rejects(restoreWithInterruptions(),/test_registry_disconnect/);
      assert.deepEqual(reads.splice(0),[...predraft.slice(1),...final.slice(0,2)]);
      assert.deepEqual((await readdir(resumed.directory)).sort(),pageFiles([...predraft,final[0]]));

      interruptedPage=undefined;
      for (const digest of [predraft[0],final[0]]) {
        const path=join(resumed.directory,digest+'.json');
        const verified=await readFile(path);
        await writeFile(path,'changed cached page');
        await assert.rejects(restoreWithInterruptions(),/swiss_final_cached_page_changed/);
        assert.deepEqual(reads.splice(0),[]);
        assert.deepEqual((await readdir(resumed.directory)).sort(),pageFiles([...predraft,final[0]]));
        await writeFile(path,verified);
      }

      const result=await restoreWithInterruptions();
      assert.deepEqual(reads,final.slice(1));
      assert.equal(result.manifestSha256,refreshed.manifestSha256);
      assert.deepEqual(await readFile(result.manifestPath),await readFile(refreshed.manifestPath));
      assert.deepEqual(resumed.calls,[]);
      assert.deepEqual(resumed.quota,[]);
    });

    const restored=await second.capture(ref(initial),restore);
    assert.equal(restored.status,'swiss_final_archive_restored');
    assert.match(restored.replayScopeSha256,/^[a-f0-9]{64}$/);
    assert.equal(restored.manifestSha256,refreshed.manifestSha256);
    assert.deepEqual(await readFile(restored.manifestPath),await readFile(refreshed.manifestPath));
    assert.equal((await second.review(JSON.parse(await readFile(restored.manifestPath)))).providerEvidenceCounts.playedMaps,2);
    const previous=await second.capture(undefined,restore);
    assert.equal(previous.manifestSha256,initial.manifestSha256);
    assert.deepEqual(await readFile(previous.manifestPath),await readFile(initial.manifestPath));
    assert.equal((await second.review(JSON.parse(await readFile(previous.manifestPath)))).providerEvidenceCounts.postponed,1);
    assert.deepEqual(second.calls,[]);
    assert.deepEqual(second.quota,[]);

    const env={...process.env,DATABASE_URL:'',PANDASCORE_API_TOKEN:'',RESEARCH_DATABASE_URL:url.toString()};
    const restoredByCli=JSON.parse(execFileSync(process.execPath,['tools/research/capture-dl30-swiss-final-pages.mjs',
      receipt,join(second.directory,'registry-only-cli'),'--refresh-from','manifest.json',initial.manifestSha256,'--from-registry'],
      {env,encoding:'utf8'}));
    assert.equal(restoredByCli.manifestSha256,restored.manifestSha256);
    const review=JSON.parse(execFileSync(process.execPath,['tools/research/review-dl30-swiss-played-maps.mjs',
      receipt,restoredByCli.manifestPath,restoredByCli.manifestSha256,'--from-registry'],{env,encoding:'utf8'}));
    assert.equal(review.providerEvidenceCounts.playedMaps,2);
    assert.equal(review.replayScopeSha256,restored.replayScopeSha256);

    await t.test('replays a downloaded revision offline and rejects altered or incomplete evidence',async()=>{
      const {manifestPath,manifestSha256,replayScopeSha256}=restoredByCli;
      const reviewArgs=['tools/research/review-dl30-swiss-played-maps.mjs',receipt];
      const offlineEnv={...env,RESEARCH_DATABASE_URL:''};
      const runOffline=(archive,scopeSha)=>spawnSync(process.execPath,[...reviewArgs,
        archive.manifestPath,archive.manifestSha256,'--offline',scopeSha],{env:offlineEnv,encoding:'utf8'});
      const assertRejected=(run,error)=>{
        assert.equal(run.status,1,run.stderr);
        assert.match(run.stderr,error);
        assert.equal(run.stdout,'');
      };
      const local=runOffline(restoredByCli,replayScopeSha256);
      assert.equal(local.status,0,local.stderr);
      assert.deepEqual(JSON.parse(local.stdout),review);

      const old=runOffline(previous,previous.replayScopeSha256);
      assert.equal(old.status,0,old.stderr);
      assert.equal(JSON.parse(old.stdout).providerEvidenceCounts.postponed,1);
      assertRejected(runOffline(restored,previous.replayScopeSha256),/swiss_replay_scope_binding/);

      const scopePath=join(second.directory,'registry-only-cli','replay-scope-'+replayScopeSha256+'.json');
      const scopeBytes=await readFile(scopePath);
      assert.equal(sha(scopeBytes),replayScopeSha256);
      await writeFile(scopePath,Buffer.concat([scopeBytes,Buffer.from(' ')]));
      assertRejected(runOffline(restoredByCli,replayScopeSha256),/swiss_final_registry_artifact_changed/);
      await writeFile(scopePath,scopeBytes);

      const manifestBytes=await readFile(manifestPath);
      assert.equal(sha(manifestBytes),manifestSha256);
      const {bodySha256}=JSON.parse(manifestBytes).pages[0];
      await unlink(join(second.directory,'registry-only-cli',bodySha256+'.json'));
      assertRejected(runOffline(restoredByCli,replayScopeSha256),/ENOENT/);
    });
  } finally {
    await Promise.all([writer?.destroy(),reader?.destroy()]);
    if (created) await sql.raw('DROP DATABASE '+dbName).execute(admin);
    await admin.destroy();
  }
});

test('refreshes only unresolved Swiss stages, resumes after a failure and preserves both revisions',async t=>{
  const f=await fixture(t);
  const initial=await f.capture();
  const original=await readFile(initial.manifestPath);
  const previous=JSON.parse(original);
  assert.deepEqual(f.calls,['701','702','703']);
  assert.deepEqual((await f.review(previous)).missingFromFinalPages,['703']);
  assert.equal((await f.review(previous)).providerEvidenceCounts.postponed,1);

  f.scope.observedAt='2026-12-09T01:00:00.000Z';
  f.pages.set('702',[finishedRow('702')]);
  f.pages.set('703',null);
  await assert.rejects(f.capture(ref(initial)),/swiss_final_http_429/);
  assert.deepEqual(f.calls,['701','702','703','702','703']);
  assert.deepEqual(f.quota.at(-1),{status:429,retryAfterMs:60000});
  assert.deepEqual(await readFile(initial.manifestPath),original);

  f.pages.set('703',[row('703','canceled')]);
  const refreshed=await f.capture(ref(initial));
  assert.deepEqual(f.calls,['701','702','703','702','703','703']);
  const bytes=await readFile(refreshed.manifestPath),manifest=JSON.parse(bytes);
  assert.equal(refreshed.manifestSha256,sha(bytes));
  assert.equal(manifest.parentManifestSha256,initial.manifestSha256);
  assert.deepEqual(manifest.refetchedStageIds,['702','703']);
  assert.deepEqual(manifest.pages[0],previous.pages[0]);
  assert.notEqual(manifest.pages[1].bodySha256,previous.pages[1].bodySha256);
  assert.equal((await f.review(previous)).providerEvidenceCounts.postponed,1);
  const current=await f.review(manifest);
  assert.equal(current.providerEvidenceCounts.playedMaps,2);
  assert.equal(current.providerEvidenceCounts.cancelled,2);
  assert.deepEqual(current.missingFromFinalPages,[]);
  assert.deepEqual(await f.capture(ref(initial)),refreshed);
  assert.deepEqual(await f.capture(),initial);
  assert.equal((await f.capture(ref(refreshed))).status,'swiss_final_archive_current');
  assert.equal(f.calls.length,6);
});

test('rejects invalid parent evidence before provider requests and observes the closed-window guard',async t=>{
  const f=await fixture(t);
  f.scope.observedAt='2026-12-08T23:59:59.999Z';
  const unknown={manifestName:'manifest.json',manifestSha256:sha('unknown parent')};
  assert.equal((await f.capture(unknown)).status,'swiss_stage_window_still_open');
  assert.deepEqual(await readdir(f.directory),[]);
  f.scope.observedAt=closedAt;
  const initial=await f.capture();
  await assert.rejects(f.capture(unknown),/discovery_file_sha_mismatch/);
  await assert.rejects(f.capture({...ref(initial),manifestName:'../manifest.json'}),/swiss_final_parent_reference/);
  assert.deepEqual(f.calls,['701','702','703']);
});

async function exerciseOverlap(t,slotForFirst,slotForSecond) {
  const first=await fixture(t),second=await fixture(t);
  const original=await first.capture();
  const previous=await readFile(original.manifestPath);
  await cp(first.directory,second.directory,{recursive:true});
  first.scope.observedAt=second.scope.observedAt='2026-12-09T01:00:00.000Z';
  first.pages.set('702',[finishedRow('702')]);
  first.pages.set('703',[row('703','canceled')]);
  const entered=Promise.withResolvers(),unblock=Promise.withResolvers();
  const refreshFrom=ref(original);
  const active=first.capture(refreshFrom,{withRefreshSlot:slotForFirst,
    readTime:async()=>{
      if (first.calls.at(-1)==='703') {
        entered.resolve();
        await unblock.promise;
        throw Error('synthetic interruption');
      }
      return first.scope.observedAt;
    }});
  const interrupted=assert.rejects(active,/synthetic interruption/);
  try {
    await Promise.race([entered.promise,active]);
    assert.deepEqual(await second.capture(refreshFrom,{withRefreshSlot:slotForSecond}),{
      status:'swiss_final_archive_busy',parentManifestSha256:original.manifestSha256,evaluationAllowed:false});
    assert.deepEqual(second.calls,[]);
    assert.deepEqual(second.quota,[]);
    assert.equal(await slotForSecond(sha('another Swiss archive revision'),async()=>true),true);
  } finally {
    unblock.resolve();
    await interrupted;
  }

  const recovered=await first.capture(refreshFrom,{withRefreshSlot:slotForSecond});
  assert.deepEqual(recovered.refetchedStageIds,['702','703']);
  assert.deepEqual(first.calls,['701','702','703','702','703','703']);
  assert.deepEqual(await readFile(original.manifestPath),previous);
  const report=await first.review(JSON.parse(await readFile(recovered.manifestPath)));
  assert.equal(report.providerEvidenceCounts.playedMaps,2);
  assert.deepEqual(await first.capture(refreshFrom,{withRefreshSlot:slotForSecond}),recovered);
  assert.equal(first.calls.length,6);
}

test('a concurrent refresh stops before claiming quota and can resume the saved stage after interruption',async t=>{
  const held=new Set();
  const slot=async (parent,action)=>{
    if (held.has(parent)) return {status:'swiss_final_archive_busy',parentManifestSha256:parent,evaluationAllowed:false};
    held.add(parent);
    try { return await action(); } finally { held.delete(parent); }
  };
  await exerciseOverlap(t,slot,slot);
});

test('independent PostgreSQL connections share the refresh lock and release it after an exception',{
  skip:!process.env.H2_TEST_DATABASE_URL
},async t=>{
  const url=process.env.H2_TEST_DATABASE_URL;
  assert(['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname),'expected_local_test_database');
  const a=createDatabase(url),b=createDatabase(url);
  t.after(()=>Promise.all([a.destroy(),b.destroy()]));
  const slotFor=db=>(parent,action)=>withSwissFinalRefreshSlot(db,receiptSha,parent,action);
  await exerciseOverlap(t,slotFor(a),slotFor(b));
});
