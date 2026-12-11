import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import pg from 'pg';
import {collectInRegistry,materializePage} from '../../tools/research/capture-dl30-h2-final-league-page.mjs';
import {captureLeagueResponse} from '../../tools/research/dl30-first-collection.mjs';
import {buildSharedH2Membership,planSharedReservation,reservationName} from '../../tools/research/dl30-h2-shared-membership.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const empty={mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
const registeredAt='2026-12-11T03:01:00.000Z';
const after='2026-12-14T00:00:00.000Z';

test('capture before the cutoff uses neither database nor transport',async()=>{
  assert.deepEqual(await collectInRegistry(null,null,{readTime:async()=>'2026-12-13T23:59:59.999Z'}),
    {status:'window_open',availableAt:after});
});

test('two operators share retained source bytes, incomplete responses and the quota-aware retry', {
  skip:!process.env.H2_TEST_DATABASE_URL
},async t=>{
  const connectionString=process.env.H2_TEST_DATABASE_URL;
  assert(['127.0.0.1','localhost','[::1]'].includes(new URL(connectionString).hostname),'expected_local_test_database');
  const schema='h2_page_'+randomUUID().replaceAll('-','');
  const a=new pg.Client({connectionString}),b=new pg.Client({connectionString});
  await a.connect();
  t.after(()=>a.end());
  await b.connect();
  t.after(()=>b.end());
  const dir=await mkdtemp(join(tmpdir(),'h2-page-'));
  try {
    await a.query('CREATE SCHEMA '+schema);
    for (const db of [a,b]) await db.query('SET search_path TO '+schema);
    await a.query('CREATE TABLE research_artifacts(sha256 text PRIMARY KEY, body bytea NOT NULL, stored_at timestamptz NOT NULL DEFAULT clock_timestamp())');
    const data=planSharedReservation(Date.parse(registeredAt),empty,empty,{});
    const reservation={data,storedAt:registeredAt,sha256:sha(JSON.stringify(data))};
    const pointer={format:'shared-research-report-v1',name:reservationName,reportFormat:data.format,sha256:reservation.sha256};
    for (const value of [data,pointer]) {
      const bytes=Buffer.from(JSON.stringify(value));
      await a.query('INSERT INTO research_artifacts VALUES ($1,$2,$3)',[sha(bytes),bytes,registeredAt]);
    }
    const review=(i,seriesId,mapIds)=>({slot:data.slots[i],h2Membership:{seriesId,firstMapAt:'2026-12-12T11:00:00.000Z',
      maps:mapIds.map(matchId=>({matchId,receiptId:matchId}))}});
    const series=review(0,'90',['201','202']);
    const membership=buildSharedH2Membership(reservation,[series],empty);
    let requests=0,claims=0;
    let reply=()=>new Response('',{status:429,headers:{'Retry-After':'60'}});
    const options={readTime:async()=>after,fetchPage:()=>captureLeagueResponse({endpoint:'/leagues/20635/matches',leagueId:'20635'},
      async url=>{
        assert.equal(url.href,'https://api.opendota.com/api/leagues/20635/matches');
        requests++;
        return reply();
      },AbortSignal.timeout(10000),async()=>true,{claim:async()=>{claims++;return {allowed:true};},observe:async()=>{}})};
    const limited=await collectInRegistry(a,membership,options);
    assert.equal(limited.status,'page_unavailable');
    assert.equal(limited.retryAfterMs,60000);
    const pageBody=ids=>JSON.stringify(ids.map(match_id=>({match_id,leagueid:20635})),null,2)+'\n';
    reply=()=>new Response(pageBody(['201']));
    const partial=await collectInRegistry(a,membership,options);
    assert.deepEqual(partial.missingMapIds,['202']);
    const again=await collectInRegistry(b,membership,options);
    assert(again.replayed && again.registrySha256===partial.registrySha256);
    assert.equal(requests,2);
    const raw=pageBody(['201','202','203','204']);
    reply=()=>new Response(raw);
    const results=await Promise.all([a,b].map(db=>collectInRegistry(db,membership,{...options,retryIncomplete:true})));
    assert.deepEqual(results.map(r=>r.replayed).sort(),[false,true]);
    assert(results.every(r=>r.status==='page_ready' && r.page.rawBody===raw));
    const expanded=buildSharedH2Membership(reservation,[series,review(1,'91',['203','204'])],empty);
    const reused=await collectInRegistry(b,expanded,options);
    assert.equal(reused.registrySha256,results[0].registrySha256);
    assert.equal(claims,3);
    assert.equal(requests,3);
    const first=await materializePage(results[0],dir),second=await materializePage(reused,dir);
    assert.equal(first.sha256,second.sha256);
    assert.equal(sha(await readFile(first.output)),first.sha256);
    assert.equal(first.payloadSha256,sha(raw));
    await writeFile(first.output,'{}');
    await assert.rejects(materializePage(reused,dir),/conflict/);
    // Isolated fixture deliberately bypasses the production immutability trigger to exercise the reader.
    await a.query('UPDATE research_artifacts SET body=$1 WHERE sha256=$2',[Buffer.from('{}'),reused.registrySha256]);
    await assert.rejects(collectInRegistry(a,expanded,options),/saved_page_hash_mismatch/);
    assert.equal(requests,3);
  } finally {
    await a.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await rm(dir,{recursive:true,force:true});
  }
});
