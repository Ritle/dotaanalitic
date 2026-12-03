import assert from 'node:assert/strict';
import test from 'node:test';
import {assessClock} from './review-dl30-round2-clock-coverage.mjs';

const ready={bindings:['a','b2'],status:'ready',playersMeetingMinimum:10,minimumMaps:12,reasons:[]};
const failed={...ready,bindings:['a','b'],status:'unavailable',playersMeetingMinimum:8,minimumMaps:0};
const meeting={first:{...failed,at:'2026-12-03T00:00:00Z'},revised:{...ready,at:'2026-12-03T17:00:00Z'}};
const clock={teams:['1','2'],firstMapAt:'2026-12-03T18:00:00Z'};
const bindings=[
  {id:'a',providerTeamId:'1',revision:1,recordedAt:'2026-12-02T18:00:00Z',usable:true},
  {id:'b',providerTeamId:'2',revision:1,recordedAt:'2026-12-02T18:00:00Z',usable:true},
  {id:'b2',providerTeamId:'2',revision:2,recordedAt:'2026-12-03T11:29:21.109981Z',usable:true}
];
const input={meeting,clock,bindings,prior:[],fetchedAt:'2026-12-03T18:15:00Z'};

test('joins history by the saved binding revision and measures its lead time',()=>{
  const result=assessClock(input);
  assert.equal(result.status,'inputs_ready_before_start');
  assert.equal(result.minimumLeadMs,23438890);
  assert.deepEqual(result.bindingIds,['a','b2']);
  const late={...clock,firstMapAt:bindings[2].recordedAt};
  assert.equal(assessClock({...input,clock:late}).status,'history_unavailable');
});

test('requires a real first-map clock and flags conflicts with a prior receipt',()=>{
  assert.equal(assessClock({...input,clock:{...clock,firstMapAt:null}}).status,'clock_pending');
  assert.equal(assessClock({...input,prior:[{...clock,firstMapAt:'2026-12-03T18:00:01Z'}]}).status,'clock_changed');
  assert.equal(assessClock({...input,prior:[{...clock,firstMapAt:'2026-12-03T18:00:00.000Z'}]}).status,'inputs_ready_before_start');
  assert.equal(assessClock({...input,prior:[{...clock,firstMapAt:'2026-12-03T18:00:01Z'},{...clock}]}).status,'clock_changed');
});

test('retains the latest pre-start binding even when its coverage has not been evaluated',()=>{
  const changed={...bindings[2],id:'b3',revision:3,recordedAt:'2026-12-03T17:59:00Z'};
  const result=assessClock({...input,bindings:[...bindings,changed]});
  assert.equal(result.status,'lineup_requires_review');
  assert.deepEqual(result.bindingIds,['a','b3']);
  assert.equal(result.playersMeetingMinimum,null);
});
