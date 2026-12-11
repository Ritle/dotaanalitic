import assert from 'node:assert/strict';
import test from 'node:test';
import {screenHistoryIntake} from '../../tools/research/screen-h2-history-intake.mjs';

const row = (map, series, league = '20') => ({
  map, series, league, start_time:1795700000, name:'Synthetic league ' + league, tier:'professional',
});
const capture = rows => ({format:'h2-historical-metadata-intake-v1', fromExclusive:'2026-11-20T00:00:00Z',
  untilExclusive:'2026-12-01T00:00:00Z', fetchedAt:'2026-12-02T00:00:00Z', rows});
const inventory = (mapIds = [], openDotaSeriesIds = []) => ({mapIds,openDotaSeriesIds});

test('one known map excludes its entire series, including sibling maps in the other inventory',()=>{
  const result = screenHistoryIntake(capture([
    row('9007199254740993','11'),row('9007199254740994','11'),row('5','12'),
    row('6','13'),row('7',null),row('8','0'),row('9','14'),row('10','14','21'),
  ]),[inventory(['9007199254740993']),inventory(['8'],['12'])]);
  assert.deepEqual(result.leagues.map(({excludedMaps,incompleteSeriesMaps,candidateMaps}) =>
    [excludedMaps,incompleteSeriesMaps,candidateMaps]),[[4,2,1],[0,1,0]]);
  assert.deepEqual(result.candidateSeries.map(s=>s.seriesId),['13']);
  assert.equal(result.independenceEstablished,false);
  assert.equal(result.completeSeriesVerified,false);
  assert.equal(result.labelsRequested,false);
});

test('the intake rejects result columns, duplicate maps and rows outside the past window',()=>{
  const fixture = row('1','11');
  assert.throws(()=>screenHistoryIntake(capture([{...fixture,radiant_win:true}]),[inventory()]));
  assert.throws(()=>screenHistoryIntake(capture([fixture,fixture]),[inventory()]),/duplicate/);
  assert.throws(()=>screenHistoryIntake(capture([{...fixture,start_time:1796200000}]),[inventory()]),/outside/);
  assert.throws(()=>screenHistoryIntake(capture([fixture]),[]),/inventory_required/);
});

test('a later exposure supplement removes the complete candidate series without changing prior evidence',()=>{
  const metadata = capture([row('1','11'),row('2','11'),row('3','12')]);
  const original = [inventory(),inventory()];
  const prior = screenHistoryIntake(metadata,original);
  const amended = screenHistoryIntake(metadata,[...original,inventory(['1'])]);
  assert.deepEqual(prior.candidateSeries.map(s=>s.seriesId),['11','12']);
  assert.deepEqual(amended.candidateSeries.map(s=>s.seriesId),['12']);
  assert.equal(amended.leagues[0].excludedMaps,2);
  assert.equal(prior.observedMaps,amended.observedMaps);
});
