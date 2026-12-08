import assert from 'node:assert/strict';
import test from 'node:test';
import {calendarDates} from '../../tools/research/reconcile-calendar-2023.mjs';

test('projects calendar days in a single month and across a month boundary',()=>{
  assert.deepEqual(calendarDates('Apr 09–23, 2023'),['2023-04-09','2023-04-23']);
  assert.deepEqual(calendarDates('Feb 22 – Mar 05, 2023'),['2023-02-22','2023-03-05']);
});
test('rejects unknown dates, wrong year and a rolled-over month',()=>{
  for(const text of ['Feb 01 – Feb 30, 2023','Feb 01–02, 2024','unannounced']) {
    assert.throws(()=>calendarDates(text));
  }
});
