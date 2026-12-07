import assert from 'node:assert/strict';
import test from 'node:test';
import {bindByOpponent} from '../../tools/research/reconcile-tier1-2025-schedules.mjs';
import {countStageFormats} from '../../tools/research/reconcile-complete-bo3-schedule.mjs';

const review={meetings:[{meetingId:'11',stage:5,candidates:['1','2']}]};
const opponents=[{id:11,stage:5,teams:['A','Bravo']}];
const maps=['1','2'].flatMap(series_id => [1,2].map(n => ({series_id,match_id:series_id+n})));
const native=maps.map(m => ({...m,radiant_name:m.series_id==='1'?'A':'C',dire_name:'B'}));
const inventory={mapIds:['11'],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};

test('one literal opponent on every map selects a unique time-compatible series',() => {
  const [row]=bindByOpponent(review,opponents,native,maps,inventory);
  assert.equal(row.seriesId,'1');
  assert.equal(row.binding,'intervals_and_one_unique_opponent');
  assert.equal(row.directHit,true);
});

test('rejects competing matches, missing evidence and changing pairs',() => {
  const both=native.map(t => ({...t,radiant_name:'A'}));
  assert.throws(() => bindByOpponent(review,opponents,both,maps,inventory),/exactly one/);
  assert.throws(() => bindByOpponent(review,opponents,native.slice(0,-1),maps,inventory),/Missing opponent/);
  assert.throws(() => bindByOpponent(review,opponents,[{...native[0],dire_name:'Changed'},...native.slice(1)],maps,inventory),/Inconsistent/);
});

test('counts BO1 only for editions with BO1 and preserves integer format validation',() => {
  const m={stage:5,status:'finished',forfeit:false,format:1,beginAt:'2025-01-01T10:00:00Z',endAt:'2025-01-01T11:00:00Z'};
  const count=(row,include) => countStageFormats({rows:[row]},{start:'2025-01-01',end:'2025-01-01'},[5],'UTC',include);
  assert.deepEqual(count(m,true),[{stageId:5,bo1:1,bo2:0,bo3:0,bo5:0}]);
  assert.throws(() => count(m,false));
  assert.throws(() => count({...m,format:'1'},true));
});
