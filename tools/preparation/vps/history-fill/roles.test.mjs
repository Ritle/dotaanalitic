import test from 'node:test';
import assert from 'node:assert/strict';
import {sample} from '../../../../tests/fixtures/preparation-role-projection.mjs';
import {OpenDotaClient} from '../../../../packages/ingestion/dist/index.js';
import {collectRoles,planRoles,evaluateRoles,roleTrial} from './roles.mjs';

const check=f=>evaluateRoles(planRoles(f.request),f.receipt(),new Date().toISOString());

test('three shared maps with swapped sides, unordered rows and within-lane farm order',async()=>{
  const f=sample(),plan=planRoles(f.request);
  const client=new OpenDotaClient({maxRequests:1,attempts:1},{fetch:async url=>{
    assert.equal(url.pathname,'/api/explorer');
    const query=url.searchParams.get('sql');
    assert.doesNotMatch(query,/radiant_win|winner|score/i);
    assert.match(query,/OFFSET 19 LIMIT 1/);
    assert.match(query,/m.start_time\+m.duration</);
    assert.match(query,/count\(DISTINCT c.account_id\)=10/);
    return new Response(f.receipt().rawBody);
  }});
  const result=evaluateRoles(plan,await collectRoles(client,plan),new Date().toISOString());
  assert.equal(result.usable,3);
  assert.deepEqual(result.proof.lineup.map(p=>p.rolePos),[1,2,3,4,5]);
  assert.doesNotMatch(JSON.stringify(result),/gold_per_min|radiant_win|duration|winner/);
  assert.equal(client.requestsUsed,1);
});

test('the 20th appearance counts, the 21st and a more recent provider exclusion do not',async()=>{
  assert.equal(check(sample({newer:17})).usable,3);
  const over=check(sample({newer:18}));
  const client=new OpenDotaClient({maxRequests:1},{fetch:async()=>assert.fail('unnecessary_request')});
  assert.equal(await collectRoles(client,planRoles(sample({newer:18}).request)),null);
  assert.equal(client.requestsUsed,0);
  assert.equal(over.complete,3);
  assert.equal(over.usable,2);
  assert.equal(over.proof,null);
  const f=sample();
  f.rows[0].recent=false;
  assert.equal(check(f).usable,2);
  assert.equal(check(f).proof,null);
});
test('ties, partial lanes and contradictory positions never create a complete five',()=>{
  const f=sample();
  f.rows[0].farm_order=null;
  assert.equal(check(f).proof,null);
  f.rows[0].farm_order=2;
  assert.equal(check(f).proof,null);
  f.rows[4].farm_order=1;
  assert.equal(check(f).usable,3);
  assert.equal(check(f).proof,null);
  f.rows[1].lane=4;
  assert.equal(check(f).usable,2);
});
test('unreviewed or partial series, unexpected membership, stale index and future times are rejected',()=>{
  for(const mutate of [
    f=>f.groups[0].r4=false,f=>f.groups[0].reasons.push('reserved_h2'),f=>f.groups[0].maps.pop(),
    f=>f.games[0][5]='999',f=>f.games[0][6]='999',f=>f.index[1].candidates[1].player_slot=0,
    f=>f.index[1].fetched_at='2100-01-01T00:00:00.000Z',f=>f.index[1].cutoff_at='2000-01-01T00:00:00.000Z',
    f=>f.games[0][3]=Date.parse(f.cutoffAt)/1000,
    f=>f.games[0][3]=Date.parse(f.cutoffAt)/1000-2592001
  ]){
    const {request}=sample();
    mutate(request);
    assert.throws(()=>planRoles(request));
  }
});
test('strict projection rows and receipt integrity reject wrong slots, extra columns and siblings',()=>{
  for(const patch of [{player_slot:128},{account_id:'2010'},{series_maps:4},{start_time:1},
    {tier:'premium'},{farm_order:0},{gold_per_min:100},{radiant_win:false}]){
    const f=sample();
    Object.assign(f.rows[0],patch);
    assert.throws(()=>check(f));
  }
  const f=sample(),plan=planRoles(f.request),receipt=f.receipt();
  assert.throws(()=>evaluateRoles(plan,{...receipt,rawBody:receipt.rawBody+' '},new Date().toISOString()),/wrong_receipt/);
  assert.throws(()=>evaluateRoles(plan,receipt,new Date(Date.parse(plan.cutoffAt)+900000).toISOString()),/stale_projection/);
  assert.throws(()=>evaluateRoles(plan,receipt,plan.cutoffAt),/stale_projection/);
  f.rows[0]=f.rows[1];
  assert.throws(()=>check(f),/invalid_side/);
});
test('wrong provider team, changed identity and manual role skip trial before any database query',async()=>{
  const f=sample(),trial=roleTrial(f.request,f.receipt());
  const preview={status:'review',reasons:['roles_missing'],proofs:{roles:null},
    selection:{players:f.request.accounts.map(accountId=>({accountId,rolePos:null}))}};
  assert.equal(await trial(null,{providerTeamId:'700'},{...preview,
    checkedAt:new Date(Date.parse(f.request.cutoffAt)+900000).toISOString()}),null);
  assert.equal(await trial(null,{providerTeamId:'701'},preview),null);
  preview.selection.players[0].rolePos=1;
  assert.equal(await trial(null,{providerTeamId:'700'},preview),null);
  preview.selection.players[0]={accountId:'2010',rolePos:null};
  assert.equal(await trial(null,{providerTeamId:'700'},preview),null);
});
