import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from '../../tools/research/research-inputs.mjs';
import {profileReview,verifyStratzProfile,checkScope,checkPositions,checkCompleteMaps,selection} from '../../tools/research/bo3-vps/priority-accounts-8482.mjs';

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

test('a second source on a proPlayers entry must match both numeric IDs and its pinned observation',()=>{
  const [entry,,role,reviewedAt]=example();
  assert.equal(verifyStratzProfile(entry,role,reviewedAt),'Pro');
  for(const key of ['accountId','providerPlayerId']) {
    const other={...role,players:[{...role.players[0],[key]:'102'}]};
    const pinned={...entry,stratzObservationSha:sha(JSON.stringify(other))};
    assert.throws(()=>verifyStratzProfile(pinned,other,reviewedAt));
  }
  assert.throws(()=>verifyStratzProfile(entry,{...role,payloadSha256:'c'.repeat(64)},reviewedAt));
  assert.throws(()=>verifyStratzProfile(entry,role,'2025-12-31T23:59:59.000Z'));
});

test('Asian qualifiers pin four accounts across two pairs of maps, including the side switches',async()=>{
  const prev=await selection('qualifiers'),current=await selection('asia');
  assert(current.reviewedAt>prev.reviewedAt);
  const groups=Map.groupBy(current.source.flatMap(s=>s.positions.map(p=>({...p,account:s.account}))),p=>p.map);
  assert.deepEqual([...groups.keys()].sort(),['8664915379','8664960655','8994513206','8994571666']);
  assert.equal(new Set(current.source.map(s=>s.account)).size,4);
  for(const s of current.source) {
    assert.equal(s.decision,'separate_account');
    assert.equal(s.maps,2);
    assert.equal(s.positions.length,s.maps);
    assert.equal(new Set(s.positions.map(p=>p.slot<5)).size,2);
  }
  for(const pair of groups.values()) {
    assert.equal(pair.length,2);
    assert.equal(pair[0].team,pair[1].team);
    assert.notEqual(pair[0].slot,pair[1].slot);
    assert.notEqual(pair[0].account,pair[1].account);
  }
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

test('supplement keeps the original holds intact and reuses the same provider captures',async()=>{
  const original=await selection(),next=await selection(true);
  assert(next.reviewedAt>original.reviewedAt);
  for(const entry of original.source.filter(s=>s.decision==='hold')) {
    const {basis,links,positions,decision,...same}=next.source.find(s=>s.account===entry.account);
    assert.deepEqual({...same,decision:'hold'},entry);
  }
  assert.deepEqual(next.source.filter(s=>s.decision==='hold').map(s=>s.account),['122797059']);
  const selected=next.source.filter(s=>s.decision==='separate_account');
  assert.equal(selected.length,6);
  assert.equal(new Set(selected.flatMap(s=>s.positions.map(p=>p.map))).size,24);
  for(const s of selected)assert.equal(s.positions.length,s.maps);
});

test('equal counts cannot hide a swapped account, map, slot, team or hero',()=>{
  const positions=[{map:'7',slot:128,team:'20',hero:'Io'},{map:'8',slot:0,team:null,hero:'Puck'}];
  const source=[{account:'1',decision:'separate_account',positions},{account:'2',decision:'hold',positions}];
  const rows=positions.map(p=>({account:'1',...p}));
  checkPositions(source,[rows[1],rows[0]]);
  for(const change of [{account:'2'},{map:'6'},{slot:1},{team:null},{hero:'Puck'}]) {
    assert.throws(()=>checkPositions(source,[{...rows[0],...change},rows[1]]),/reviewed positions changed/);
  }
  assert.throws(()=>checkPositions(source,[rows[0],rows[0]]));
  assert.throws(()=>checkPositions(source,[...rows,{...rows[0],account:'2'}]));
});

test('qualifier review is separate from previous decisions and covers each slot once',async()=>{
  const prev=await selection(true),current=await selection('qualifiers');
  assert.deepEqual(prev,await selection('followup'));
  assert.deepEqual(await selection(),await selection('original'));
  await assert.rejects(selection('unknown'),/unknown review scope/);
  assert(current.reviewedAt>prev.reviewedAt);
  const positions=current.source.flatMap(s=>s.positions);
  assert.equal(positions.length,15);
  assert.equal(new Set(positions.map(p=>p.map+'/'+p.slot)).size,15);
  assert.equal(new Set(positions.map(p=>p.map)).size,7);
  assert.equal(new Set(current.source.map(s=>s.account)).size,6);
  for(const s of current.source) {
    assert(!prev.source.some(p=>p.account===s.account));
    assert.equal(s.decision,'separate_account');
    assert.equal(s.positions.length,s.maps);
  }
});

test('a shared map must have exactly the reviewed gaps before and ten distinct players after',()=>{
  const rows=[{map:'7'},{map:'8'},{map:'7'},{map:'7'}];
  const first={map:'7',slots:10,known:7},second={map:'8',slots:10,known:9};
  checkCompleteMaps(rows,[second,first],false);
  checkCompleteMaps(rows,[{...first,known:10},{...second,known:10}],true);
  for(const bad of [{slots:9},{known:6},{known:8},{map:'8'},{map:'9'}]) {
    assert.throws(()=>checkCompleteMaps(rows,[second,{...first,...bad}],false));
  }
  assert.throws(()=>checkCompleteMaps(rows,[first],false));
  assert.throws(()=>checkCompleteMaps(rows,[{...first,known:10},second],true));
});
