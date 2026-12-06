import assert from 'node:assert/strict';
import test from 'node:test';
import {classify, idOverlap, legacy2023} from '../../tools/research/bo3-independent-capacity.mjs';

const cutoff = '2026-11-23T12:42:00.000Z';
const before = '2026-11-23T12:41:59.999Z';
const empty = () => ({mapIds:new Set(),openDotaSeriesIds:new Set(),pandaScoreMeetingIds:new Set()});
const row = {meetingId:'31',seriesId:'41',mapIds:['51','52'],endAt:before,lastMapEndAt:before,membership:'verified_node'};

test('a single sibling, meeting or native series excludes the whole BO3, with separate namespaces', () => {
  for (const [field,id] of [['mapIds','52'],['openDotaSeriesIds','41'],['pandaScoreMeetingIds','31']]) {
    const ids=empty(); ids[field].add(id);
    assert.equal(classify(row,ids,cutoff),'exposed');
  }
  const ids=empty(); ids.mapIds.add('41');
  assert.equal(idOverlap(ids,row),false);
  assert.equal(classify(row,ids,cutoff),'metadata_candidate');
});

test('both the complete meeting and last native map must finish strictly before the cutoff', () => {
  for (const field of ['endAt','lastMapEndAt']) {
    assert.equal(classify({...row,[field]:cutoff},empty(),cutoff),'outside_cutoff');
    assert.equal(classify({...row,[field]:null},empty(),cutoff),'unknown_completion');
  }
});

test('partial membership, placement uncertainty and technical decisions remain distinct', () => {
  assert.equal(classify({...row,seriesId:null},empty(),cutoff),'membership_pending');
  assert.equal(classify({...row,mapIds:['51','51']},empty(),cutoff),'membership_pending');
  assert.equal(classify({...row,membership:'series_list_only'},empty(),cutoff),'membership_pending');
  assert.equal(classify({...row,hold:true},empty(),cutoff),'placement_hold');
  assert.equal(classify({...row,hold:true,disclosed:true},empty(),cutoff),'exposed');
  assert.equal(classify({...row,technical:true},empty(),cutoff),'technical');
});

test('a possible native ID cannot by itself remove an ambiguous historical meeting from an upper bound', () => {
  const ids=empty(); ids.openDotaSeriesIds.add('41');
  const meetings=[
    {meetingId:'1',status:'time_unresolved',candidates:['41']},
    {meetingId:'2',status:'matched_candidate',candidates:['41']},
    {meetingId:'3',status:'matched_candidate',candidates:['41','42'],parallelBinding:{seriesId:'42'}},
    {meetingId:'4',status:'technical',candidates:[]}
  ];
  assert.equal(legacy2023([{leagueId:'7',name:'test',denominator:4,meetings}],ids)[0].upperBeforeVerification,2);
});
