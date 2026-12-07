import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyEditionWindow} from '../../tools/research/reconcile-calendar-2024.mjs';

const dates = ['2024-05-20','2024-05-26'];
const schedule = [
  {status:'canceled',beginAt:null,endAt:null},
  {status:'finished',beginAt:dates[0]+'T10:00:00Z',endAt:dates[0]+'T12:00:00Z'},
  {status:'finished',beginAt:dates[1]+'T10:00:00Z',endAt:dates[1]+'T12:00:00Z'}
];
test('calendar boundary uses the last played day including the final', () => {
  verifyEditionWindow(schedule,...dates);
  assert.throws(()=>verifyEditionWindow(schedule,dates[0],'2024-05-25'));
});
test('missing match times or an empty played schedule cannot establish edition dates', () => {
  assert.throws(()=>verifyEditionWindow(schedule.slice(0,1),...dates));
  assert.throws(()=>verifyEditionWindow([...schedule,{...schedule[1],endAt:null}],...dates));
});
