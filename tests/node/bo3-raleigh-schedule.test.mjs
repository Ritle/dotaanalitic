import test from 'node:test';
import assert from 'node:assert/strict';
import {stageFormats} from '../../tools/research/reconcile-raleigh-schedule.mjs';

const event = {start:'2025-04-07',end:'2025-04-13'};
const fixture = {stage:16410,format:5,status:'finished',forfeit:false,
  beginAt:'2025-04-13T21:00:00Z',endAt:'2025-04-14T01:21:23Z'};

test('counts the group BO3 separately and includes a final ending on April 13 in Raleigh', () => {
  const rows = [fixture,{...fixture,stage:16409,format:3,beginAt:'2025-04-09T21:46:06Z',endAt:'2025-04-10T00:10:13Z'}];
  const formats = stageFormats({rows},event);
  assert.deepEqual(formats.map(f => [f.bo3,f.bo5]),[[0,0],[1,0],[0,1]]);
});

test('rejects a meeting ending on the following local day or carrying an unknown format', () => {
  assert.throws(() => stageFormats({rows:[{...fixture,endAt:'2025-04-14T04:00:00Z'}]},event),/outside edition/);
  assert.throws(() => stageFormats({rows:[{...fixture,format:null}]},event));
});
