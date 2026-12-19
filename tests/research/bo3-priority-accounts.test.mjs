import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from '../../tools/research/research-inputs.mjs';
import {profileReview,checkScope} from '../../tools/research/bo3-vps/priority-accounts-8482.mjs';

function example() {
  const account='101',fetchedAt='2026-01-01T00:00:00.000Z';
  const rawBody=JSON.stringify({profile:{account_id:101,steamid:'76561197960265829',personaname:'Display'}});
  const profile={rawBody,source:{provider:'opendota',endpoint:'/players/101',knownAt:null,fetchedAt,payloadSha256:sha(rawBody)}};
  const role={provider:'stratz',sourceKey:'stratz:player:101',eventAt:null,knownAt:null,fetchedAt,
    payloadSha256:'b'.repeat(64),players:[{accountId:account,providerPlayerId:account,providerTeamId:null,name:'Pro',roles:[]}]};
  const entry={account,openDota:'Display',openDotaSha:sha(rawBody),stratz:'Pro',stratzObservationSha:sha(JSON.stringify(role))};
  return [entry,profile,role,'2026-01-02T00:00:00.000Z'];
}

test('pro name requires the same numeric owner and keeps its observation clock',()=>{
  const args=example();
  const review=profileReview(...args);
  assert.equal(review.accounts[0].alias,'Pro');
  assert.equal(review.professionalAlias.fetchedAt,args[2].fetchedAt);
  assert.equal(review.source.knownAt,args[1].source.fetchedAt);
  args[2].players=[];
  args[0].stratz=null;
  args[0].stratzObservationSha=sha(JSON.stringify(args[2]));
  assert.equal(profileReview(...args).accounts[0].alias,'Display');
});

test('rejects source substitution, wrong account, edited proof and a future observation',()=>{
  for(const change of [
    (e,p)=>p.rawBody+=' ',(e,p)=>p.source.endpoint='/players/102',
    (e,p,r)=>r.players[0].providerPlayerId='102',(e,p,r)=>r.players[0].accountId='102',
    (e,p,r)=>r.fetchedAt='2026-01-03T00:00:00.000Z',
    (e,p,r)=>r.players.push({...r.players[0]}),(e,p,r)=>r.sourceKey='stratz:player:102'
  ]) {
    const args=example();
    change(...args);
    args[0].stratzObservationSha=sha(JSON.stringify(args[2]));
    assert.throws(()=>profileReview(...args));
  }
});

test('rejects partial, blocked, duplicate, frozen or occupied slots and never admits held accounts',()=>{
  const source=[{account:'1',decision:'separate_account',maps:2,singleGaps:1},{account:'2',decision:'hold'}];
  const plan={status:'ready',rows:[{accountId:'1',action:'create'}]};
  const rows=['7','8'].map(map=>({account:'1',map,single:map==='7',player:null,ready:true}));
  assert.equal(checkScope(source,[plan],rows),false);
  for(const extra of [{account:'2'},{map:'7'},{ready:false},{player:'4'},{single:true}]) {
    assert.throws(()=>checkScope(source,[plan],[rows[0],{...rows[1],...extra}]));
  }
  assert.throws(()=>checkScope(source,[plan],rows.slice(0,1)));
  assert.throws(()=>checkScope(source,[{...plan,status:'blocked'}],rows));
  const done={status:'already_applied',rows:[{accountId:'1',playerId:'5'}]};
  assert.equal(checkScope(source,[done],rows.map(r=>({...r,player:'5'}))),true);
});

test('review covers each priority account exactly once and does not expand beyond the queue',async()=>{
  const read=async f=>JSON.parse(await readFile(new URL('../../docs/evidence/'+f,import.meta.url)));
  const {source}=await read('s3-09-priority-accounts-8482.json');
  const {review}=await read('s3-09-grouped-recovery-8482.json');
  assert.deepEqual(source.map(({account,maps,singleGaps})=>({account,maps,singleGaps})),
    review.filter(r=>r.singleGaps).map(({status,...r})=>r));
  assert.deepEqual(source.filter(s=>s.decision==='hold').map(s=>s.account),
    ['103812784','1433323770','115296681','893135754']);
});
