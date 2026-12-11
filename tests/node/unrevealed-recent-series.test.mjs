import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildRecentSeriesQuery, recentSeriesQuery, screenRecentSeries, currentScreen} from '../../tools/research/screen-unrevealed-recent-series.mjs';

const start = Date.parse('2026-12-09T00:00:00Z') / 1000;
const map = (league,series,mapId,startOffset=60)=>({league,series,map:mapId,
  name:'Synthetic tournament',tier:'professional',series_type:1,start_time:start+startOffset});
const capture = rows=>{
  const body = JSON.stringify({err:null,rowCount:rows.length,rows});
  return {query:recentSeriesQuery,body,sha256:sha(body),fetchedAt:'2026-12-11T12:00:00.000Z'};
};
const sources = mapIds=>[{name:'shared_registry',inventory:{mapIds,openDotaSeriesIds:[]}}];

test('a missing or altered BLAST final supplement stops current screening before registry access',async()=>{
  const metadata=Buffer.from(JSON.stringify(capture([map('8','10','100')])));
  const unexpectedRegistryRead=()=>assert.fail('registry read before required supplement check');
  for (const [reader,reason] of [
    [async()=>{ throw new Error('file unavailable'); },'blast_ix_final_unavailable'],
    [async()=>Buffer.from('{}'),'blast_ix_final_digest_mismatch'],
  ]) {
    const report=await currentScreen(metadata,[],unexpectedRegistryRead,reader);
    assert.equal(report.status,'incomplete');
    assert.equal(report.reason,reason);
    assert.equal(report.registered,false);
    assert.equal(report.series,undefined);
  }
});

test('withholds candidate decisions when only a registry and an unrelated supplement are available',async()=>{
  const registry=Buffer.from(JSON.stringify({observedAt:'2026-12-11T13:00:00Z',revisions:['r1'],inventory:sources([])[0].inventory}));
  const other=Buffer.from(JSON.stringify(sources([])[0].inventory));
  const report=await currentScreen(Buffer.from(JSON.stringify(capture([map('8','10','100')]))),[registry,other],
    async()=>({r4:null}));
  assert.equal(report.status,'incomplete');
  assert.equal(report.reason,'r4_unavailable');
  assert.equal(report.registered,false);
  assert.equal(report.series,undefined);
});

test('a replaced r4 file and an unavailable registry both leave screening incomplete',async()=>{
  const bytes=Buffer.from(JSON.stringify(capture([map('8','10','100')])));
  const damaged=await currentScreen(bytes,[],async()=>({r4:Buffer.from('{}')}));
  assert.equal(damaged.reason,'r4_digest_mismatch');
  assert.equal(damaged.series,undefined);
  const offline=await currentScreen(bytes,[],async()=>({reason:'registry_unavailable'}));
  assert.equal(offline.status,'incomplete');
  assert.equal(offline.reason,'registry_unavailable');
  assert.equal(offline.series,undefined);
});

test('current screening flags known unlinked maps without inventing their series',()=>{
  const page=capture([map('8',null,'100'),map('8','0','101')]);
  const inventory=[{name:'r4',inventory:{mapIds:['100'],openDotaSeriesIds:[]}}];
  const report=screenRecentSeries(page,inventory,{checkUnlinked:true});
  assert.deepEqual(report.unlinked.map(row=>[row.decision,row.hits]),[
    ['excluded_known_map',['r4']],['awaiting_series_id',[]]]);
  assert.deepEqual(report.series,[]);
  assert.equal(screenRecentSeries(page,inventory).unlinked[0].decision,'awaiting_series_id');
});

test('a league-bound exposure excludes five sibling maps and keeps an unrelated native-ID collision pending',()=>{
  const rows=['101','102','103','104','105'].map((id,i)=>map('8','10',id,i+1));
  const report=screenRecentSeries(capture([...rows,map('9','10','200')]),[
    {name:'blast_ix_final',seriesLeagueId:'8',inventory:{mapIds:['101'],openDotaSeriesIds:['10']}},
  ]);
  const [final,other]=report.series;
  assert.equal(final.decision,'excluded_whole_series');
  assert.equal(final.mapIds.length,5);
  assert.deepEqual(final.hits,[{source:'blast_ix_final',mapIds:['101'],nativeSeries:true}]);
  assert.equal(other.decision,'awaiting_evidence');
  assert.deepEqual(other.hits,[]);
  assert(other.pending.includes('native_id_shared_across_leagues'));
});

test('binds later windows to the captured query and checks cutoff, earlier siblings and unlinked maps',()=>{
  const window = {fromInclusive:'2026-12-11T00:00:00.000Z',untilExclusive:'2026-12-11T18:00:00.000Z'};
  const offset = 2*86400;
  const packet = rows=>({...capture(rows),window,query:buildRecentSeriesQuery(window),fetchedAt:window.untilExclusive});
  const rows = [map('8','10','100',offset-1),map('8','10','101',offset),map('9',null,'102',offset)];
  const report = screenRecentSeries(packet(rows),sources([]));
  assert.deepEqual(report.window,window);
  assert.equal(report.series[0].decision,'started_before_window');
  assert.equal(report.unlinked.length,1);
  assert.throws(()=>screenRecentSeries({...packet(rows),query:recentSeriesQuery},sources([])),/unexpected metadata query/);
  assert.throws(()=>screenRecentSeries({...packet(rows),fetchedAt:window.fromInclusive},sources([])),/before cutoff/);
  assert.throws(()=>screenRecentSeries(packet([map('8',null,'103',offset-1)]),sources([])),/outside window/);
  assert.throws(()=>screenRecentSeries(packet([map('8','10','104',offset+18*3600)]),sources([])),/invalid map time/);
  assert.throws(()=>buildRecentSeriesQuery({...window,untilExclusive:window.fromInclusive}),/empty screening window/);
  assert.throws(()=>buildRecentSeriesQuery({...window,fromInclusive:'2026-02-31T00:00:00.000Z'}),/UTC whole seconds/);
});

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
