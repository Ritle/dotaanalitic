import assert from 'node:assert/strict';
import test from 'node:test';
import {screenGroupParticipation} from './audit-bo3-1418-confirmed-accounts.mjs';
const a='101',b='102';
const row=(matchId,accountId,startedAtUs,completedAtUs)=>({matchId,accountId,startedAtUs,completedAtUs});
const check=rows=>screenGroupParticipation(rows,[a,b]);

test('counts distinct matches and allows consecutive maps with touching clocks',()=>{
  const first=row('31',a,'100','200');
  const second=row('32',b,'200','300');
  const observed=check([second,first,first,row('33','999','190','225')]);
  assert.deepEqual(observed.mapsByAccount,{[a]:1,[b]:1});
  assert.equal(observed.uniqueMaps,2);
  assert.deepEqual(observed.simultaneousMaps,[]);
  assert.deepEqual(observed.withinMapDuplicates,[]);
  assert.deepEqual(observed,check([first,second]));
});
test('distinguishes accounts on one map from separate overlapping maps',()=>{
  const observed=check([row('31',a,'100','200'),row('31',b,'100','200'),row('32',b,'199','250')]);
  assert.equal(observed.uniqueMaps,2);
  assert.deepEqual(observed.withinMapDuplicates,['31']);
  assert.deepEqual(observed.simultaneousMaps,[['31','32']]);
});
test('equal totals do not mask different membership or clocks',()=>{
  const first=row('31',a,'100','200');
  const observations=check([first,row('32',b,'200','300')]);
  const changedMembership=check([first,row('33',b,'200','300')]);
  const changedClock=check([first,row('32',b,'201','300')]);
  assert.deepEqual(observations.mapsByAccount,changedMembership.mapsByAccount);
  assert.notEqual(observations.mapAccountsSha256,changedMembership.mapAccountsSha256);
  assert.equal(observations.mapAccountsSha256,changedClock.mapAccountsSha256);
  assert.notEqual(observations.mapClocksSha256,changedClock.mapClocksSha256);
});
test('reports unknown completion and refuses conflicting map clocks',()=>{
  assert.deepEqual(check([row('31',a,'100',null)]).unknownClockMaps,['31']);
  assert.throws(()=>check([row('31',a,'100','200'),row('31',b,'100','201')]),/conflicting same-map clocks/);
});
