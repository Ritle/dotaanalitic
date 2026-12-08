import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compareSlots,compareRoster} from './audit-epl-lynx-slots.mjs';

const native=[0,1,2,3,4,128,129,130,131,132].map((playerSlot,i)=>({playerSlot,accountId:String(i+1)}));
const other=native.map(p=>({player_slot:p.playerSlot,account_id:p.accountId})).reverse();
test('accounts are compared by slot across both sides',()=>{
  assert.equal(compareSlots(native,other)[5].slot,128);
  assert.throws(()=>compareSlots(native,other.slice(1)),/slot count/);
  assert.throws(()=>compareSlots(native,[other[1],...other.slice(1)]),/expected one record/);
  assert.throws(()=>compareSlots(native,other.map(p=>p.player_slot===130?{...p,account_id:'1'}:p)),/account conflict/);
});
test('an unlinked roster name remains a candidate and the unplayed registered account is reported',()=>{
  const players=[{name:'One',linkedAccount:'1'}, {name:'Two',providerPlayerId:'20',unlinked:true},
    {name:'Three',linkedAccount:'3'}, {name:'Four',providerPlayerId:'40',unlinked:true}];
  const slots=[{account:'1',localName:'Other alias'},{account:'2',openDotaName:'two'},{account:'9',localName:'X'}];
  const result=compareRoster({name:'Team',players},slots,slots);
  assert.equal(result.linkedAndPlayed,1);
  assert.equal(result.slots[0].linkedPlayer,'One');
  assert.equal(result.slots[1].linkedPlayer,null);
  assert.deepEqual(result.slots[1].nameCandidates,[{name:'Two',pandaId:'20'}]);
  assert.deepEqual(result.slots[2].nameCandidates,[]);
  assert.deepEqual(result.linkedButAbsent,[players[2]]);
  assert.deepEqual(compareRoster({name:'Team',players},slots,[...slots,{account:'3'}]).linkedButAbsent,[]);
});
