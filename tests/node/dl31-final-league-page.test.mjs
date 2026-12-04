import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {captureDl31FinalLeaguePage,readDl31FinalLeaguePage} from '../../tools/research/capture-dl31-final-league-page.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {syntheticRegistrationOptions} from '../fixtures/dl31-detail-capture.mjs';

const scope={receiptSha256:sha('registration'),reportSha256:sha('slots'),leagueId:'300',
  sourceSha256:{firstArchive:sha('first'),schedule:sha('schedule')},exposure:{registeredSha256:sha('exclusions')},
  series:[{slot:'first',pandaScoreMeetingId:'42'}],playedMapIds:['100','101','102']};
const first={archiveSha256:scope.sourceSha256.firstArchive,registrationSha256:scope.receiptSha256,leagueId:'300',
  operationId:'00000000-0000-4000-8000-000000000001',bodySha256:sha('first response'),
  observedAt:'2027-01-21T00:00:00.000Z',maps:[{matchId:'100'}]};
const now='2027-02-03T00:00:00.000Z';
const body='[ {"match_id":101, "note":"тест"}, {"match_id":"102"} ]\n';

async function fixture(t) {
  const directory=await mkdtemp(resolve(import.meta.dirname,'../../.tools/league-page-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const options={...syntheticRegistrationOptions(scope,{scheduleSha256:scope.sourceSha256.schedule,exposure:scope.exposure,slots:scope.series}),
    readFirstResponse:async(digest,id)=>digest===scope.receiptSha256 && id===first.operationId?first:null,
    readTime:async()=>now,budget:{claim:async()=>({allowed:true}),observe:async()=>{}}};
  let requests=0;
  return {file:join(directory,'archive.json'),requests:()=>requests,
    capture:(response=()=>new Response(body),overrides={})=>captureDl31FinalLeaguePage(scope,first,directory,
      {...options,fetcher:async url=>{requests++;assert.equal(url.pathname,'/api/leagues/300/matches');return response();},...overrides})};
}

test('pinned final bytes and the first page cover the full register even after the window closes',async t=>{
  const f=await fixture(t),result=await f.capture();
  assert.equal(result.status,'final_league_page_saved');
  assert.equal(result.page.rawBody,body);
  assert.equal(result.page.payloadSha256,sha(body));
  assert.equal(result.archiveSha256,sha(await readFile(f.file)));
  assert.deepEqual((await readDl31FinalLeaguePage(scope,first,f.file,result.archiveSha256)).page,result.page);
  const replay=await f.capture(undefined,{readTime:async()=>'2027-02-10T00:00:00.000Z'});
  assert.equal(replay.archiveSha256,result.archiveSha256);
  assert.equal(replay.replayed,true);
  assert.equal(f.requests(),1);
  await assert.rejects(readDl31FinalLeaguePage(scope,first,f.file,sha('wrong')),/sha_mismatch/);
  await assert.rejects(readDl31FinalLeaguePage({...scope,reportSha256:sha('different')},first,f.file,result.archiveSha256),/binding_mismatch/);
  const changed=JSON.parse(await readFile(f.file,'utf8'));
  changed.base64=Buffer.from('[]').toString('base64');
  const bytes=JSON.stringify(changed);
  await writeFile(f.file,bytes);
  await assert.rejects(readDl31FinalLeaguePage(scope,first,f.file,sha(bytes)),/bytes_mismatch/);
});

test('a missing played map survives replay and an interrupted reservation stops new requests',async t=>{
  const f=await fixture(t);
  const partial=await f.capture(()=>new Response('[{"match_id":"101"}]'));
  assert.equal(partial.status,'final_league_page_incomplete');
  assert.deepEqual(partial.missingMapIds,['102']);
  assert.deepEqual((await f.capture()).missingMapIds,['102']);
  await unlink(f.file);
  assert.equal((await f.capture()).status,'final_league_attempt_outcome_unknown');
  assert.equal(f.requests(),1);
});

test('registration, time and quota gates precede dispatch and a provider 429 consumes the final request',async t=>{
  const f=await fixture(t);
  assert.equal((await f.capture(undefined,{readRegistration:async()=>null})).status,'registration_receipt_required');
  await assert.rejects(f.capture(undefined,{readFirstResponse:async()=>({...first,bodySha256:sha('foreign')})}),/first_response_mismatch/);
  assert.equal((await f.capture(undefined,{readTime:async()=>'2027-02-01T10:00:00.000Z'})).status,'collection_window_still_open');
  assert.equal((await f.capture(undefined,{readTime:async()=>'2027-02-09T00:00:00.000Z'})).status,'collection_window_closed');
  const denied=await f.capture(undefined,{budget:{claim:async()=>({allowed:false,retryAfterMs:60000})}});
  assert.equal(denied.status,'final_league_not_dispatched');
  assert.equal(denied.retryAfterMs,60000);
  assert.equal(f.requests(),0);
  let observed;
  const limited=await f.capture(()=>new Response('',{status:429,headers:{'retry-after':'30'}}),
    {budget:{claim:async()=>({allowed:true}),observe:async(...args)=>{observed=args;}}});
  assert.equal(limited.status,'final_league_request_failed');
  assert.equal(limited.httpStatus,429);
  assert.deepEqual(observed.slice(0,2),[429,30000]);
  assert.equal((await f.capture()).archiveSha256,limited.archiveSha256);
  assert.equal(f.requests(),1);
});

test('conflicting league IDs retain the original response and cannot become enrollment evidence',async t=>{
  const f=await fixture(t),raw='[{"match_id":101,"leagueid":999}]';
  const result=await f.capture(()=>new Response(raw));
  assert.equal(result.status,'final_league_request_failed');
  assert.equal(result.reason,'final_league_payload_invalid');
  assert.equal(JSON.parse(await readFile(f.file,'utf8')).bodySha256,sha(raw));
  assert.equal((await readDl31FinalLeaguePage(scope,first,f.file,result.archiveSha256)).page,undefined);
});

test('a connection loss after dispatch consumes the attempt and keeps the transport error private',async t=>{
  const f=await fixture(t);
  const lost=await f.capture(()=>{throw Error('test-only-private-transport-text');});
  assert.equal(lost.status,'final_league_request_failed');
  assert.equal(lost.reason,'source_network_error');
  assert.equal(lost.httpStatus,null);
  assert.equal((await f.capture()).archiveSha256,lost.archiveSha256);
  assert.equal(f.requests(),1);
  assert(!(await readFile(f.file,'utf8')).includes('private-transport-text'));
});

test('a response crossing the assessment deadline is retained with a failure',async t=>{
  const f=await fixture(t);
  const times=[now,now,'2027-02-09T00:00:00.000Z'];
  const result=await f.capture(undefined,{readTime:async()=>times.shift()});
  assert.equal(result.reason,'collection_window_closed');
  assert.equal(result.status,'final_league_request_failed');
  assert.equal(JSON.parse(await readFile(f.file,'utf8')).bodySha256,sha(body));
});
