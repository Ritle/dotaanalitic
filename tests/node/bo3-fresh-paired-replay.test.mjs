import assert from 'node:assert/strict';
import test from 'node:test';
import {disjoint, checkPandaClocks} from '../../tools/research/bo3-fresh-panda-clocks.mjs';
import {screenMaps} from '../../tools/research/bo3-fresh-paired-screen.mjs';
import {resolveRoster, verifiedMap} from '../../tools/research/bo3-fresh-paired-replay.mjs';

const map = (id,series,league='1') => ({id,series,league,start_time:100,duration:10,radiant:'23',dire:'24'});
const inputs = [map('1','100'),map('2','100'),map('3','200','2'),map('4',null),map('5','300'),map('6','400','3')];
const candidates = inputs.filter(m=>m.id!=='2').map(m=>({...m,end:110}));
test('a protected sibling, held edition, absent series or conflicting meeting time blocks outcome access',()=>{
  const registry={mapIds:['2'],openDotaSeriesIds:[]};
  const gate=screenMaps(candidates,inputs,inputs,registry,new Set(['2']),['400']);
  assert.deepEqual(gate.allowed,['5']);
  assert.deepEqual(gate.held.map(h=>h.reasons),[['REGISTERED_MEMBER'],['RESERVED_EDITION'],['MISSING_SERIES'],['PANDASCORE_CLOCK_OVERLAP']]);
  const detail=[...inputs,map('7',null)];
  const unbound=screenMaps(candidates,inputs,detail,{mapIds:['7'],openDotaSeriesIds:[]},new Set(),[]);
  assert(!unbound.allowed.includes('5'));
});
test('PandaScore counts must place every registered meeting outside each observed series interval',async()=>{
  assert.equal(await disjoint(['1','2'],100,110,p=>p['range[end_at]']?1:0),false);
  await assert.rejects(disjoint(['1'],100,110,()=>1),/invalid disjoint/);
  const held=await checkPandaClocks(['1'],[{series:'27',start:200,end:201},{series:'28',start:202,end:203}],p=>
    Number(Boolean(p['range[end_at]'] && Date.parse(p['range[end_at]'].split(',')[1])>=201000)));
  assert.deepEqual(held,['27']);
});
test('known players keep their rating, new accounts stay separate and ambiguous identities are held',()=>{
  const link=(externalAccountId,playerId,status='verified')=>({externalAccountId,playerId,status,provider:'opendota'});
  const resolve=resolveRoster([link('1','10'),link('2','20'),link('3','20'),link('4','40','provisional')]);
  assert.deepEqual(resolve('1'),{accountId:'1',playerId:'10'});
  assert.deepEqual(resolve('10'),{accountId:'10',playerId:'-10'});
  for(const id of ['2','3','4']) assert.equal(resolve(id),null);
});
test('verified outcomes must agree with the frozen participants, sides, series, timestamps and pro classification',()=>{
  const players=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(i+1)]);
  const witness={...map('1','100'),players,tier:'premium'};
  const row={...witness,lobby_type:1,radiant_win:false};
  const receiptTime='2026-11-27T00:00:00Z';
  assert.equal(verifiedMap(row,witness,witness,receiptTime).teamAWon,false);
  for(const override of [{players:players.toReversed()},{radiant:'25'},{duration:11},{series:'200'},{radiant_win:null},{lobby_type:0}])
    assert.throws(()=>verifiedMap({...row,...override},witness,witness,receiptTime));
});
