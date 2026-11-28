import assert from 'node:assert/strict';
import test from 'node:test';
import {archiveQuery} from '../../tools/research/bo5-finalist-archive-probe.mjs';
import {screenFinal} from '../../tools/research/bo5-finalist-eligibility.mjs';
import {placementSignals} from '../../tools/research/bo5-placement-screen.mjs';

const t={id:'787859',league:'15439',series:'123',maps:['100'],start:'2023-06-25T14:54:18.000Z'};
const probes=['league','map'].map(kind=>{
  const {url,original}=archiveQuery(t,kind);
  return {id:t.id,kind,url:url.href,original,http:200,status:'no_index_entry',records:[],payloadSha256:'a'.repeat(64)};
});
const facts={lineup_facts:0,preparations:0,all_prior_roster_snapshots:0};
const registry={mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
test('only the placement signal is retained regardless of the order of the two teams',()=>{
  for (const pair of ['BB | GG','GG | BB']) {
    assert.deepEqual(placementSignals('example | Tier 1 | DreamLeague Season 20 | org | date | '+pair),
      [{id:t.id,kind:'placement_row'}]);
  }
  assert.deepEqual(placementSignals('DreamLeague S20 | GG vs BB'),[]);
  assert.deepEqual(placementSignals('DreamLeague S21 | winner GG'),[]);
});
test('unknown exposure, prior placement and previous native ID hold are distinct',()=>{
  const result=screenFinal(t,probes,facts,{hits:[]},registry);
  assert.equal(result.availability,'no_prematch_evidence_found');
  assert.equal(result.exposure,'no_signal_in_checked_records');
  assert.equal(result.admitted,false);
  assert.equal(screenFinal(t,probes,facts,{hits:[{id:t.id,kind:'placement_row'}]},registry).exposure,'hold_prior_placement_row');
  assert.equal(screenFinal(t,probes,facts,{hits:[]},{...registry,mapIds:t.maps}).exposure,'prior_registry_overlap');
});
test('archive failure, wrong scope and captures at cutoff cannot prove pre-start availability',()=>{
  const screen=(map,f=facts)=>screenFinal(t,[probes[0],map],f,{hits:[]},registry);
  assert.equal(screen({...probes[1],http:429,status:'http_error'}).availability,'incomplete_source_check');
  assert.throws(()=>screen({...probes[1],url:'https://example.org/'}));
  assert.throws(()=>screen({...probes[1],status:'prior_capture',records:[{original:probes[1].original,capturedAt:t.start}]}));
  assert.equal(screen(probes[1],{...facts,preparations:1}).availability,'source_requires_review');
});
