import assert from 'node:assert/strict';
import test from 'node:test';
import {chooseFive,eligibleSlot} from './dl30-playoff-bo3.mjs';

test('closed or rescheduled slots cannot be captured after either deadline',()=>{
  const slot={scheduledAt:'2026-12-09T11:00:00Z',teams:[1,2],format:3};
  const now=Date.parse(slot.scheduledAt);
  assert.equal(eligibleSlot(slot,slot,now-1),'ready');
  assert.equal(eligibleSlot(slot,{...slot,scheduledAt:'2026-12-10T11:00:00Z'},now),'closed');
  assert.equal(eligibleSlot(slot,{...slot,scheduledAt:'2026-12-08T11:00:00Z'},now-1),'closed');
  assert.equal(eligibleSlot(slot,{...slot,teams:[1]},now-1),'awaiting_opponents');
  assert.equal(eligibleSlot(slot,{...slot,format:5},now-1),'changed_format');
  assert.equal(eligibleSlot(slot,undefined,now-1),'awaiting_schedule_or_started');
});

test('selection respects the registration cutoff and rejects superseded or unverified bindings',()=>{
  const players=Array.from({length:5},(_,i)=>({playerId:String(i+1),accountId:String(i+11),identityStatus:'verified'}));
  const links=new Map(players.map(p=>[p.accountId,p.playerId]));
  const first={providerTeamId:'4',revision:1,recordedAt:'2026-11-20T10:00:00Z',usable:true,players};
  const second={...first,revision:2,recordedAt:'2026-12-03T10:00:00Z',usable:false};
  const cutoff=Date.parse(second.recordedAt);
  assert.equal(chooseFive([first,second],4,links,cutoff),first);
  assert.equal(chooseFive([first,second],4,links,cutoff+1),null);
  assert.equal(chooseFive([first],4,new Map(),cutoff),null);
});
