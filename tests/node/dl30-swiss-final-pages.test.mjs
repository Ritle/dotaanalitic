import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {test} from 'node:test';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {captureSwissFinalPages,withSwissFinalRefreshSlot} from '../../tools/research/capture-dl30-swiss-final-pages.mjs';
import {reconcileSwissPlayedMaps} from '../../tools/research/review-dl30-swiss-played-maps.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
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

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'dl30-swiss-final-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const stages=['701','702','703'].map((id,index)=>({id,round:index+1}));
  const scope={receiptSha256:receiptSha,pandaScoreEditionId:'700',status:'swiss_schedule_archive_reviewed',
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
  const capture=(refreshFrom,override={})=>captureSwissFinalPages(receiptSha,directory,{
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

test('another operator restores both exact revisions from PostgreSQL without invoking PandaScore',{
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
    const shared=swissFinalArchiveRegistry(writer,'share');
    const readOnly=swissFinalArchiveRegistry(reader,'restore');
    const first=await fixture(t),second=await fixture(t);
    const initial=await first.capture(undefined,{registry:shared});
    first.scope.observedAt=second.scope.observedAt='2026-12-09T01:00:00.000Z';
    first.pages.set('702',[finishedRow('702')]);
    first.pages.set('703',[row('703','canceled')]);
    const refreshed=await first.capture(ref(initial),{registry:shared});
    assert.deepEqual(first.calls,['701','702','703','702','703']);

    const restored=await second.capture(ref(initial),{registry:readOnly});
    assert.equal(restored.status,'swiss_final_archive_restored');
    assert.equal(restored.manifestSha256,refreshed.manifestSha256);
    assert.deepEqual(await readFile(restored.manifestPath),await readFile(refreshed.manifestPath));
    assert.equal((await second.review(JSON.parse(await readFile(restored.manifestPath)))).providerEvidenceCounts.playedMaps,2);
    const previous=await second.capture(undefined,{registry:readOnly});
    assert.equal(previous.manifestSha256,initial.manifestSha256);
    assert.deepEqual(await readFile(previous.manifestPath),await readFile(initial.manifestPath));
    assert.equal((await second.review(JSON.parse(await readFile(previous.manifestPath)))).providerEvidenceCounts.postponed,1);
    assert.deepEqual(second.calls,[]);
    assert.deepEqual(second.quota,[]);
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
