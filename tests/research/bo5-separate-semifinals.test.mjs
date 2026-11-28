import assert from 'node:assert/strict';
import test from 'node:test';
import {measureSeparate} from '../../tools/research/bo5-separate-semifinals.mjs';

const cutoff='2026-01-02T12:00:00.000Z';
const final={series:'3',league:'4',teams:['20','10'],cutoff};
const early={series:'1',winner:'10',teams:['10','11'],endedAt:'2026-01-01T12:00:00.000Z'};
const late={series:'2',winner:'20',teams:['20','21'],endedAt:'2026-01-02T11:00:00.000Z'};

test('compares separately played semifinals by team identity in either input order',()=>{
  const row=measureSeparate(final,[late,early]);
  assert.deepEqual(row.rest.map(r=>r.seconds),[3600,86400]);
  assert.equal(row.differenceSeconds,82800);
  assert.equal(row.longerRestTeam,'10');
  assert.equal(measureSeparate(final,[early,{...late,endedAt:early.endedAt}]).longerRestTeam,null);
});

test('rejects a shared semifinalist, newcomer, and a series ending at final start',()=>{
  assert.throws(()=>measureSeparate(final,[early,{...late,teams:['20','11']}]),/overlap/);
  assert.throws(()=>measureSeparate(final,[early,{...late,winner:'21'}]));
  assert.throws(()=>measureSeparate(final,[early,{...late,endedAt:cutoff}]),/before/);
});
