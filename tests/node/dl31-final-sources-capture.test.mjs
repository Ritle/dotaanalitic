import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {captureDl31FinalSources} from '../../tools/research/capture-dl31-final-sources.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const receipt = sha('synthetic DL31 receipt');
const closedAt = '2027-02-02T00:00:00.000Z';
const valveBytes = ' { "info": {"league_id":900}, "series_infos":[], "node_groups":[] }\n';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'dl31-final-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const scope = {status:'ready',receiptSha256:receipt,observedAt:closedAt,window:{untilExclusive:closedAt},
    scheduleSha256:sha('synthetic schedule'),openDotaLeagueId:'900',pandaScoreEditionId:'700',
    stages:[{id:'701'},{id:'702'}]};
  const calls = [], claims = [];
  const options = {readScope:async()=>scope,readTime:async()=>scope.observedAt,apiToken:'synthetic-secret',
    budget:{beforeRequest:async()=>claims.push('claim'),observe:async()=>{}},
    fetcher:async (url,init)=>{
      calls.push(url.href);
      assert.equal(init.redirect,'error');
      assert.equal(init.credentials,'omit');
      if (url.hostname==='www.dota2.com') {
        assert(!new Headers(init.headers).has('Authorization'));
        assert.equal(url.searchParams.get('league_id'),'900');
        return new Response(valveBytes);
      }
      assert.equal(new Headers(init.headers).get('Authorization'),'Bearer synthetic-secret');
      const stageId=Number(url.pathname.split('/')[2]);
      return new Response(' '+JSON.stringify([{id:stageId,league_id:4125,serie_id:700,tournament_id:stageId,
        videogame:{slug:'dota-2'}}])+'\n',{headers:{'x-page':'1','x-per-page':'100','x-total':'1'}});
    }};
  return {dir,scope,options,calls,claims,run:()=>captureDl31FinalSources(receipt,'synthetic-schedule',dir,options)};
}

test('requires a receipt and closed window before paths, quotas or HTTP are used',async t=>{
  const f = await fixture(t);
  f.scope.status='registration_receipt_required';
  assert.equal((await f.run()).status,'registration_receipt_required');
  f.scope.status='ready';
  f.scope.observedAt='2027-02-01T23:59:59.999Z';
  assert.equal((await f.run()).status,'collection_window_still_open');
  assert.deepEqual(await readdir(f.dir),[]);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.claims,[]);
});

test('archives approved stages and Valve bytes, then verifies them without provider calls',async t=>{
  const f = await fixture(t), result = await f.run();
  assert.equal(result.status,'dl31_final_sources_verified');
  assert.equal(result.evaluationAllowed,false);
  assert.equal(f.calls.length,3);
  assert.equal(f.claims.length,2);
  const panda = await readFile(result.panda.manifestPath);
  assert.equal(result.panda.manifestSha256,sha(panda));
  assert.equal(JSON.parse(panda).pages.length,2);
  const valve = await readFile(result.valve.manifestPath);
  assert.equal(result.valve.manifestSha256,sha(valve));
  assert.equal(await readFile(join(f.dir,JSON.parse(valve).sha256+'.json'),'utf8'),valveBytes);
  f.options.apiToken=undefined;
  f.options.fetcher=()=>assert.fail('provider requested during replay');
  assert.deepEqual(await f.run(),result);
  await writeFile(join(f.dir,JSON.parse(valve).sha256+'.json'),valveBytes+' ');
  await assert.rejects(f.run(),/valve_sha/);
});

test('after Valve fails, repeats only the missing provider and rejects an answer for another league',async t=>{
  const f = await fixture(t);
  const fetcher = f.options.fetcher;
  f.options.fetcher = (url,init)=>url.hostname==='www.dota2.com'
    ? new Response(valveBytes.replace('900','901')) : fetcher(url,init);
  await assert.rejects(f.run(),/valve_league/);
  assert(!(await readdir(f.dir)).includes('valve.json'));
  f.options.fetcher=fetcher;
  assert.equal((await f.run()).status,'dl31_final_sources_verified');
  assert.equal(f.claims.length,2);
  assert.equal(f.calls.length,3);
});
