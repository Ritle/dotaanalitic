import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {recentSeriesQuery, screenRecentSeries} from '../../tools/research/screen-unrevealed-recent-series.mjs';

const start = Date.parse('2026-12-09T00:00:00Z') / 1000;
const map = (league,series,mapId,startOffset=60)=>({league,series,map:mapId,
  name:'Synthetic tournament',tier:'professional',series_type:1,start_time:start+startOffset});
const capture = rows=>{
  const body = JSON.stringify({err:null,rowCount:rows.length,rows});
  return {query:recentSeriesQuery,body,sha256:sha(body),fetchedAt:'2026-12-11T12:00:00.000Z'};
};
const sources = mapIds=>[{name:'shared_registry',inventory:{mapIds,openDotaSeriesIds:[]}}];

test('one known map excludes the whole series and equal native IDs keep separate league membership',()=>{
  const [one,two] = screenRecentSeries(capture([map('8','10','100'),map('8','10','101'),
    map('9','10','102')]),sources(['101'])).series;
  assert.equal(one.decision,'excluded_whole_series');
  assert.deepEqual(one.mapIds,['100','101']);
  assert.equal(two.decision,'awaiting_evidence');
  assert(two.pending.includes('native_id_shared_across_leagues'));
  assert(two.pending.includes('observed_map_count_below_format_minimum'));
  const nativeOnly = screenRecentSeries(capture([map('8','10','100'),map('8','10','101')]),
    [{name:'shared_registry',inventory:{mapIds:[],openDotaSeriesIds:['10']}}]).series[0];
  assert.equal(nativeOnly.decision,'excluded_whole_series');
  assert.equal(nativeOnly.hits[0].nativeSeries,true);
});

test('keeps earlier siblings, rejects outcome-bearing rows and the reserved DL30 league',()=>{
  const report = screenRecentSeries(capture([map('8','10','100',-60),map('8','10','101'),
    map('8',null,'102')]),sources([]));
  assert.equal(report.series[0].decision,'started_before_window');
  assert.equal(report.unlinked[0].decision,'awaiting_series_id');
  assert.equal(report.eligibleSeries,0);
  assert.throws(()=>screenRecentSeries(capture([{...map('8','10','100'),winner:true}]),sources([])),/winner/);
  assert.throws(()=>screenRecentSeries(capture([map('20635','10','100')]),sources([])),/protected league/);
});
