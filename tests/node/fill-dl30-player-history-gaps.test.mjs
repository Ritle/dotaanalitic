import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewedTargets,selectBatch} from '../../tools/research/fill-dl30-player-history-gaps.mjs';

test('a reviewed selection uses gaps of the adopted account and requires the current verified roster',()=>{
  const documentedAccount={account:'22',absentMapIds:['102']};
  const audit={players:[{name:'A',selected:{account:'11',absentMapIds:['101']},documentedAccount}]};
  const review={team:'7',revision:3,players:[{providerPlayer:'9',priorSelection:'11',account:'22'},{providerPlayer:'8',account:'33'}]};
  const member={providerPlayerId:'9',accountId:'22',identityStatus:'verified'};
  const binding={providerTeamId:'7',revision:3,usable:true,players:[member]};
  assert.deepEqual(reviewedTargets(audit,review,binding),[{name:'A',selected:documentedAccount}]);
  for(const changed of [{revision:4},{usable:false},{players:[{...member,accountId:'11'}]},{players:[{...member,identityStatus:'conflict'}]}]){
    assert.throws(()=>reviewedTargets(audit,review,{...binding,...changed}));
  }
  assert.throws(()=>reviewedTargets({players:[]},review,binding),/missing_audited_account/);
});

test('selects confirmed accounts with the lowest local coverage and only exposed missing maps',()=>{
  const players=[
    {name:'A',account:'1',playerId:'10',localMaps:9,missing:['6','7','8','9','10','11']},
    {name:'B',account:'2',playerId:'20',localMaps:2,missing:['8','10']},
    {name:'C',account:'3',playerId:null,localMaps:0,missing:['8']}
  ];
  const result=selectBatch(players,new Set(['6','8','9','10','11']),new Set(['6','7','8','9','10']));
  assert.deepEqual(result.map(row=>[row.id,row.targets.map(target=>target.account)]),
    [['10',['2','1']],['8',['2','1']],['9',['1']]]);
});

test('limits each run to six accounts and three maps per account',()=>{
  const ids=Array.from({length:28},(_,index)=>String(index+100));
  const players=Array.from({length:7},(_,index)=>({name:String(index),account:String(index+1),playerId:String(index+1),
    localMaps:index,missing:ids.slice(index*4,index*4+4)}));
  const result=selectBatch(players,new Set(ids),new Set(ids));
  assert.equal(result.length,18);
  assert.equal(new Set(result.flatMap(row=>row.targets.map(target=>target.account))).size,6);
  assert(!result.some(row=>row.targets.some(target=>target.account==='7')));
});

test('a full reviewed batch retains all exposed gaps and both accounts on shared maps',()=>{
  const players=[
    {name:'Frank',account:'22',playerId:'2',localMaps:12,missing:['11','12','13','14','15','16']},
    {name:'Parker',account:'33',playerId:'3',localMaps:10,missing:['13','14','17']}
  ];
  const missing=new Set(['11','12','13','14','15','17']);
  const exposed=new Set(['11','12','13','14','16','17']);
  const result=selectBatch(players,missing,exposed,120);
  assert.deepEqual(result.map(row=>[row.id,row.targets.map(target=>target.account)]),
    [['17',['33']],['14',['33','22']],['13',['33','22']],['12',['22']],['11',['22']]]);
});
