import assert from 'node:assert/strict';
import test from 'node:test';
import {selectMain} from '../../tools/research/reconcile-universe6-schedule.mjs';

const stages = [[17226,'Play-In Group A'],[17227,'Play-In Group B'],[17228,'Play-In Playoffs'],
  [17363,'Group A'],[17364,'Group B'],[17365,'Playoffs']].map(([id,name]) => ({id,name}));
const qualifier = {id:1,stage:17226,beginAt:'2025-07-26T08:00:00Z',endAt:'2025-07-26T09:00:00Z'};
const main = {id:2,stage:17365,beginAt:'2025-08-23T08:00:00Z',endAt:'2025-08-23T09:00:00Z'};
const schedule = {total:2,rows:[qualifier,main]};
const event = {start:'2025-08-19',end:'2025-08-24'};
const map = m => ({start_time:Date.parse(m.beginAt)/1000,duration:900});

test('separates play-in and main event from a shared edition and league ID', () => {
  const scope=selectMain(stages,schedule,[map(qualifier),map(main)],event);
  assert.deepEqual(scope.meetings.rows,[main]);
  assert.deepEqual(scope.maps,[map(main)]);
  assert.deepEqual(scope.excludedStages.map(s => s.listed),[1,0,0]);
});

test('rejects unknown stages, cross-stage duplicates and unaccounted native maps', () => {
  assert.throws(() => selectMain(stages,{...schedule,rows:[qualifier,{...main,stage:999}]},[],event),/outside known stages/);
  assert.throws(() => selectMain(stages,{...schedule,rows:[qualifier,{...main,id:1}]},[],event),/Duplicate provider meeting/);
  assert.throws(() => selectMain(stages,schedule,[{...map(main),start_time:map(qualifier).start_time+86400}],event),/outside both stages/);
});
