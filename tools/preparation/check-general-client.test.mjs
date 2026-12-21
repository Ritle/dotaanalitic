import test from 'node:test';
import assert from 'node:assert/strict';
import {summarize,verifyOperator} from './check-general-client.mjs';

const accounts=Array.from({length:5},(_,i)=>({providerPlayerId:String(200+i),accountId:String(300+i)}));
const head={provider_team_id:'501',revision:4,accounts,lineup:accounts.map((p,i)=>({...p,role:i+1})),
  roles_confirmed_at:new Date('2026-01-03T02:00:00Z')};
const binding={providerTeamId:'501',usable:true,
  players:accounts.map((p,i)=>({...p,playerId:String(50+i),identityStatus:'verified'}))};
const local=new Map([['501',binding]]);
test('requires the correct device login and only bounded write access',()=>{
  const ok={login:'dota_registry_pc2',can_save:true,direct_dml:false};
  verifyOperator('pc2',ok);
  for(const access of [{...ok,can_save:false},{...ok,direct_dml:true},{...ok,login:'dota_registry_pc1'},null])
    assert.throws(()=>verifyOperator('pc2',access),/operator_access/);
  assert.throws(()=>verifyOperator('other',{...ok,login:'dota_registry_other'}));
});
test('checks the same remote rows on distinct local IDs without emitting personal data',()=>{
  const second={...head,provider_team_id:'502',lineup:null,roles_confirmed_at:null};
  const b={...binding,providerTeamId:'502'};
  const a=summarize([head,second],new Map([...local,['502',b]]));
  const other={...binding,players:binding.players.map((p,i)=>({...p,playerId:String(400+i)})).reverse()};
  assert.deepEqual(summarize([second,head],new Map([['501',other],['502',b]])),a);
  assert.equal(a.ready,true);assert.equal(a.withRoles,1);assert.equal(a.mappedRoles,1);
  assert.equal(JSON.stringify(a).includes('playerId'),false);
  assert.notEqual(summarize([{...head,revision:5},second],local).digest,a.digest);
});
test('reports gaps, account conflicts and invalid confirmations separately',()=>{
  assert.equal(summarize([],local).ready,false);
  assert.equal(summarize([head],new Map()).missing,1);
  const check=patch=>summarize([head],new Map([['501',{...binding,...patch}]]));
  assert.equal(check({players:binding.players.map(p=>({...p,accountId:'800'}))}).different,1);
  assert.equal(check({players:binding.players.map(p=>({...p,identityStatus:'rejected'}))}).unverified,1);
  assert.equal(check({usable:false}).ready,false);
  assert.equal(summarize([{...head,roles_confirmed_at:new Date('2099-01-01')}],local).ready,false);
});
