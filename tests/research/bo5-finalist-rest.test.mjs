import assert from 'node:assert/strict';
import test from 'node:test';
import {measureRest} from '../../tools/research/bo5-finalist-rest.mjs';

const cutoff='2026-01-02T12:00:00.000Z';
const upper={team:'10',route:'upper',status:'verified',endedAt:'2026-01-01T12:00:00.000Z'};
const lower={team:'20',route:'lower',status:'verified',endedAt:'2026-01-02T10:30:00.000Z'};
const final={series:'1',league:'3',kind:'double_elimination',bothVerified:true,cutoff,teams:['20','10']};
const result={series:'1',league:'3',upper:'10',winner:'20'};

test('uses route identity across dates and identifies reversed and equal intervals',()=>{
  const row=measureRest({...final,routes:[lower,upper]},result);
  assert.deepEqual([row.upper.seconds,row.lower.seconds,row.differenceSeconds,row.longerRest],[86400,5400,81000,'upper']);
  assert.equal(measureRest({...final,routes:[{...upper,endedAt:lower.endedAt},lower]},result).longerRest,'tie');
  assert.equal(measureRest({...final,routes:[{...upper,endedAt:'2026-01-02T11:00:00.000Z'},lower]},result).longerRest,'lower');
});

test('rejects a missing clock, equality with final start and mismatched team binding',()=>{
  for (const endedAt of [null,cutoff,'2026-01-02T12:00:01.000Z'])
    assert.throws(()=>measureRest({...final,routes:[{...upper,endedAt},lower]},result));
  assert.throws(()=>measureRest({...final,routes:[upper,lower]},{...result,upper:'20'}));
});
