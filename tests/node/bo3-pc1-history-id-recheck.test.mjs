import assert from 'node:assert/strict';
import test from 'node:test';
import {screenCandidate} from '../../tools/research/recheck-pc1-bo3-history-ids.mjs';

const row = {editionId:'11',meetingId:'31',seriesId:'41',mapIds:['51','52']};
const inv = (mapIds=[],openDotaSeriesIds=[],pandaScoreMeetingIds=[]) =>
  ({mapIds:new Set(mapIds),openDotaSeriesIds:new Set(openDotaSeriesIds),pandaScoreMeetingIds:new Set(pandaScoreMeetingIds)});
const exclude = new Set();

test('a meeting, native series or any one sibling map blocks the whole BO3', ()=>{
  for(const registry of [inv([],[],['31']),inv([],['41']),inv(['52'])]){
    const result=screenCandidate(row,{registry},exclude);
    assert.equal(result.status,'known_overlap');
    assert.deepEqual(result.mapIds,['51','52']);
    assert.deepEqual(Object.keys(result.hits),['registry']);
  }
});

test('same numeric values in unrelated provider namespaces are not evidence', ()=>{
  const result=screenCandidate(row,{registry:inv(['31','41'],['31','51'],['41','52'])},exclude);
  assert.equal(result.status,'no_recorded_overlap');
  assert.deepEqual(result.hits,{});
});

test('keep per-source reasons even when an edition is excluded as Tier 2', ()=>{
  const result=screenCandidate(row,{registry:inv(['51']),localMain:inv([],['41'])},new Set(['11']));
  assert.equal(result.status,'tier2_excluded');
  assert.deepEqual(result.hits,{registry:{meeting:false,series:false,maps:['51']},
    localMain:{meeting:false,series:true,maps:[]}});
});
