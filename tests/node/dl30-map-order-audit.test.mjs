import assert from 'node:assert/strict';
import test from 'node:test';
import {auditMapOrder} from '../../tools/research/dl30-map-order-audit.mjs';

const time=minutes=>new Date(Date.UTC(2026,11,2,12,minutes)).toISOString();
const games=[0,60].map((t,i)=>({id:40+i,position:i+1,begin_at:time(t+1),end_at:time(t+45),winnerId:'7',length:2640}));
const maps=[0,60].map((t,i)=>({id:String(90+i),end:time(t+30),observedAt:time(100),duration:1800,winner:'7'}));

test('clock pairing survives two duration discrepancies but rejects exchanged maps with the same winner',()=>{
  assert.equal(auditMapOrder(games,maps),'matched');
  assert.equal(auditMapOrder(games,maps.toReversed()),'order_unconfirmed');
});

test('missing receipts, ambiguous intersections, touching boundaries and winner conflicts cannot establish order',()=>{
  assert.equal(auditMapOrder(games,[maps[0],{...maps[1],end:null}]),'protocol_missing');
  assert.equal(auditMapOrder(games,[maps[0],{...maps[1],observedAt:time(80)}]),'protocol_missing');
  assert.equal(auditMapOrder([{...games[0],end_at:time(62)},games[1]],maps),'order_unconfirmed');
  assert.equal(auditMapOrder([{...games[0],begin_at:time(30)},games[1]],maps),'order_unconfirmed');
  assert.equal(auditMapOrder(games,[maps[0],{...maps[1],winner:'8'}]),'winner_conflict');
  assert.equal(auditMapOrder(games,[maps[0],maps[0]]),'membership_conflict');
});
