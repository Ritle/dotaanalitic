import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {OpenDotaError} from '../../packages/ingestion/dist/index.js';
import {captureDl31MapDetails,readDl31DetailScope,verifyDl31MapDetails}
  from '../../tools/research/capture-dl31-map-details.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const root = resolve(import.meta.dirname,'../..');
const digest = name => sha('test '+name);
const readyAt = '2027-02-03T00:00:00.000Z';

async function fixture(t) {
  const parent = await mkdtemp(join(root,'.tools','dl31-map-details-test-'));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const directory = join(parent,'archive'), reportPath = join(parent,'report.json');
  const report = {format:'dl31-final-slot-reconciliation-v1',receiptSha256:digest('receipt'),leagueId:'900',
    missingStages:[],unregisteredPandaScoreMeetings:[],unboundValveNodes:[],unmatchedFirstArchiveMapIds:[],
    denominatorVerified:true,playedMapCount:3,firstArchiveSha256:digest('first'),
    valveManifestSha256:digest('valve'),scheduleSha256:digest('schedule'),finalManifestSha256:digest('final'),
    exposure:{registeredSha256:digest('registered'),shared:{inventorySha256:digest('inventory'),revisions:[digest('shared')]}},
    slots:[
      {slot:'group',pandaScoreMeetingId:'41',bestOf:2,mapIds:['500','501'],valveNodeId:'555',openDotaSeriesId:'800',
        membershipConfirmed:true,technicalNoMaps:false,status:'excluded_whole_series',reasons:[]},
      {slot:'semifinal',pandaScoreMeetingId:'42',bestOf:1,mapIds:['502'],valveNodeId:'556',openDotaSeriesId:'801',
        membershipConfirmed:true,technicalNoMaps:false,status:'bound_native_series',reasons:[]},
      {slot:'final',pandaScoreMeetingId:'43',bestOf:5,mapIds:[],valveNodeId:null,openDotaSeriesId:null,
        membershipConfirmed:false,technicalNoMaps:true,status:'technical_no_maps',reasons:[]}
    ],evaluationAllowed:false};
  const raw = JSON.stringify(report);
  await writeFile(reportPath,raw);
  const scope = await readDl31DetailScope(reportPath,sha(raw));
  const pins = {policySha256:digest('policy'),proposalSha256:digest('proposal')};
  const registration = {receiptSha256:scope.receiptSha256,registeredAt:'2027-01-18T00:00:00.000Z',evidence:{
    format:'dl31-owner-review-v2',firstScheduledAt:'2027-01-20T00:00:00.000Z',openDotaLeagueId:'900',
    scheduleSha256:report.scheduleSha256,exclusionUnionSha256:report.exposure.registeredSha256,
    manifest:pins,plannedSeries:3,slots:report.slots.map(slot=>({slot:slot.slot,matchId:slot.pandaScoreMeetingId}))
  }};
  const requests = [], quota = {claims:0,statuses:[]};
  let now = Date.parse(readyAt), until = now;
  const advance = ms=>{now+=ms;};
  const options = {...pins,readRegistration:async()=>registration,readTime:async()=>new Date(now).toISOString(),rpm:45,
    providerBudget:{
      async beforeRequest(){
        if (now<until) throw new OpenDotaError('source_rate_limited',null,null,until-now);
        quota.claims++;
      },
      async observe(status,retryAfterMs){
        quota.statuses.push({status,retryAfterMs});
        if (retryAfterMs!==null) until=now+retryAfterMs;
      }
    },
    transport:{now:()=>now,sleep:async ms=>advance(ms),
      fetch:async url=>{
        assert.equal(url.origin,'https://api.opendota.com');
        const matchId = url.pathname.match(/^\/api\/matches\/(\d+)$/)?.[1];
        assert(scope.playedMapIds.includes(matchId));
        requests.push(matchId);
        return reply(matchId);
      }
    }};
  let reply = matchId => new Response(body(matchId));
  return {scope,directory,reportPath,report,options,registration,requests,quota,advance,setReply:value=>{reply=value;}};
}

function body(matchId,fields={}) {
  return JSON.stringify({match_id:matchId,leagueid:'900',series_id:matchId==='502'?'801':'800',
    start_time:Date.parse('2027-01-20T01:00:00.000Z')/1000,duration:1800,radiant_win:true,
    // Archive an irregular draft as received. Draft and hero quality are assessed later.
    picks_bans:[{unrecognized:'retained verbatim'}],...fields},null,2)+'\n';
}

test('requires a pinned registered report and closed playing window before using any quota',async t=>{
  const f = await fixture(t);
  await assert.rejects(readDl31DetailScope(f.reportPath,digest('wrong')),/discovery_file_sha_mismatch/);
  assert.equal((await captureDl31MapDetails(f.scope,f.directory,{
    ...f.options,readRegistration:async()=>null
  })).status,'registration_receipt_required');
  assert.equal((await captureDl31MapDetails(f.scope,f.directory,{
    ...f.options,readTime:async()=>'2027-02-01T23:59:59.999Z'
  })).status,'collection_window_still_open');
  assert.equal((await captureDl31MapDetails(f.scope,f.directory,{
    ...f.options,readTime:async()=>'2027-02-09T00:00:00.000Z'
  })).status,'collection_window_closed');
  f.registration.evidence.slots[0].matchId='999';
  await assert.rejects(captureDl31MapDetails(f.scope,f.directory,f.options),/dl31_detail_slots_mismatch/);
  assert.deepEqual(f.requests,[]);
  assert.equal(f.quota.claims,0);
  await assert.rejects(readFile(join(f.directory,'plan.json')),{code:'ENOENT'});
});

test('resumes only missing details, retains excluded maps and replays offline from pinned bytes',async t=>{
  const f = await fixture(t);
  f.setReply(id=>id==='501'?new Response(null,{status:503,headers:{'retry-after':'90'}}):new Response(body(id)));
  const first = await captureDl31MapDetails(f.scope,f.directory,f.options);
  assert.deepEqual([first.status,first.archivedMaps,first.nextMapId,first.retryAfterMs],
    ['dl31_details_partial',1,'501',90000]);
  assert.deepEqual(f.requests,['500','501']);
  assert.deepEqual(f.quota.statuses.at(-1),{status:503,retryAfterMs:90000});
  await assert.rejects(readFile(join(f.directory,'manifest.json')),{code:'ENOENT'});
  const firstBytes = await readFile(join(f.directory,'map-500.json'));
  assert.equal(JSON.parse(firstBytes).rawBody,body('500'));
  f.setReply(id=>new Response(body(id)));
  const paused = await captureDl31MapDetails(f.scope,f.directory,f.options);
  assert.equal(paused.retryAfterMs,90000);
  assert.equal(paused.attemptsReserved,2);
  assert.deepEqual(f.requests,['500','501']);
  f.advance(paused.retryAfterMs);
  const complete = await captureDl31MapDetails(f.scope,f.directory,f.options);
  assert.equal(complete.status,'dl31_details_captured');
  assert.equal(complete.archivedMaps,3);
  assert.equal(complete.attemptsReserved,4);
  assert.deepEqual(f.requests,['500','501','501','502']);
  assert.deepEqual(await readFile(join(f.directory,'map-500.json')),firstBytes);
  const verified = await verifyDl31MapDetails(f.scope,f.directory,complete.manifestSha256);
  assert.equal(verified.status,'dl31_details_verified');
  assert.equal(verified.evaluationAllowed,false);
  const cli = execFileSync(process.execPath,['tools/research/capture-dl31-map-details.mjs','verify',
    f.reportPath,f.scope.reportSha256,f.directory,complete.manifestSha256],{cwd:root,encoding:'utf8'});
  assert.deepEqual(JSON.parse(cli),verified);
  const repeated = await captureDl31MapDetails(f.scope,f.directory,{
    ...f.options,readTime:async()=>'2027-02-09T00:00:00.000Z'
  });
  assert.deepEqual(repeated,verified);
  assert.deepEqual(f.requests,['500','501','501','502']);

  await writeFile(join(f.directory,'map-500.json'),Buffer.concat([firstBytes,Buffer.from(' ')]));
  await assert.rejects(verifyDl31MapDetails(f.scope,f.directory,complete.manifestSha256),/dl31_detail_manifest_replay_mismatch/);
  await assert.rejects(captureDl31MapDetails(f.scope,f.directory,f.options),/dl31_detail_manifest_replay_mismatch/);
  assert.equal(f.quota.claims,4);
});

test('retains failed reservations and collects later maps without certifying a smaller sample',async t=>{
  const f = await fixture(t);
  f.setReply(id=>id==='500'?new Response(null,{status:429,headers:{'retry-after':'60'}}):new Response(body(id)));
  for (let i=0;i<2;i++) {
    const result = await captureDl31MapDetails(f.scope,f.directory,f.options);
    assert.equal(result.reason,'source_rate_limited');
    f.advance(result.retryAfterMs);
  }
  const result = await captureDl31MapDetails(f.scope,f.directory,f.options);
  assert.equal(result.status,'dl31_details_partial');
  assert.equal(result.reason,'dl31_detail_map_attempts_exhausted');
  assert.deepEqual(result.exhaustedMapIds,['500']);
  assert.equal(result.archivedMaps,2);
  assert.equal(result.playedMaps,3);
  assert.deepEqual(f.requests,['500','500','501','502']);
  await assert.rejects(readFile(join(f.directory,'manifest.json')),{code:'ENOENT'});
});

test('rejects a response with conflicting tournament membership and a changed report on resume',async t=>{
  const f = await fixture(t);
  f.setReply(id=>new Response(body(id,{series_id:'999'})));
  await assert.rejects(captureDl31MapDetails(f.scope,f.directory,f.options),/dl31_detail_series_mismatch/);
  assert.deepEqual(f.requests,['500']);
  await assert.rejects(readFile(join(f.directory,'map-500.json')),{code:'ENOENT'});
  const changed = JSON.stringify({...f.report,finalManifestSha256:digest('another source')});
  await writeFile(f.reportPath,changed);
  const newScope = await readDl31DetailScope(f.reportPath,sha(changed));
  await assert.rejects(captureDl31MapDetails(newScope,f.directory,f.options),/discovery_file_sha_mismatch/);
  assert.deepEqual(f.requests,['500']);
});
