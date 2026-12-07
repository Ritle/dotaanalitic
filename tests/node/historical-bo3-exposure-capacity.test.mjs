import assert from 'node:assert/strict';
import test from 'node:test';
import {auditRows,capacity} from '../../tools/research/historical-bo3-exposure-capacity.mjs';

const cutoff = '2026-01-02T00:00:00Z';
const meeting = {meetingId:'10',seriesId:'20',mapIds:['30','31'],status:'metadata_candidate',
  membership:'verified_node',endAt:'2026-01-01T04:00:00Z',lastMapEndAt:'2026-01-01T03:59:00Z'};
const frame = {meetingId:'10',seriesId:'20',edition:'test',status:'retrospective_ready'};
const edition = rows => ({slug:'test',editionId:'1',played:rows.length,rows});
const source = ids => ({first:{mapIds:new Set(ids),openDotaSeriesIds:new Set(),pandaScoreMeetingIds:new Set()}});
const audit = (row,ids,frames=[frame]) => auditRows([edition([row])],frames,source(ids),cutoff)[0];

test('exposure of the second map excludes the entire BO3 and records its source', () => {
  const row = audit(meeting,['31']);
  assert.equal(row.status,'exposed');
  assert.deepEqual(row.hits,[{source:'first',mapIds:['31'],series:false,meeting:false}]);
});
test('fixture and series IDs do not match IDs in the map namespace', () => {
  assert.equal(audit(meeting,['10','20']).status,'no_recorded_overlap');
});
test('manual disclosure, placement hold, missing membership and exact cutoff remain distinct', () => {
  for (const [changes,status] of [[{disclosed:true},'exposed'],[{hold:true},'placement_hold'],
    [{membership:null},'membership_pending'],[{lastMapEndAt:cutoff},'outside_cutoff']]) {
    assert.equal(audit({...meeting,...changes},[],[]).status,status);
  }
});
test('missing frames, unknown rating status and a shared map across fixtures fail closed', () => {
  assert.throws(() => audit(meeting,[],[]),/missing frozen/);
  assert.throws(() => audit(meeting,[],[{...frame,status:'other'}]),/unexpected Elo/);
  assert.throws(() => auditRows([edition([meeting,{...meeting,meetingId:'11',seriesId:'21'}])],[frame],{},cutoff));
});
test('both denominators retain pending, placement and history gaps', () => {
  const rows = Object.entries({no_recorded_overlap:114,exposed:20,membership_pending:6,placement_hold:4,
    opening_history_below_threshold:1}).flatMap(([status,count]) => Array.from({length:count},(_,i) => ({status,editionId:i%8})));
  const policy = {minimumCoverage:0.8,minimumSeriesPerFormat:100};
  const result = capacity(rows,policy);
  assert.equal(result.representedEditions,8);
  assert.deepEqual(result.allPlayed,{denominator:145,ratio:114/145,required:116});
  assert.deepEqual(result.afterDocumentedExclusions,{denominator:125,ratio:114/125,required:100});
  assert.equal(capacity([],policy).allPlayed.ratio,null);
});
