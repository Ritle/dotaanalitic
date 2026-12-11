import test from 'node:test';
import assert from 'node:assert/strict';
import {jointRehearsalFixture} from '../fixtures/h2-joint-registration.mjs';
import {syntheticBindings} from '../fixtures/h2-joint-exclusions.mjs';
import {screenJointExclusions,screenUpcomingMeetings} from '../../tools/research/screen-h2-joint-exclusions.mjs';

const receipt = {syntheticOnly:true,scopes:jointRehearsalFixture().organizers};
const empty = () => ({mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]});
const bindings = () => syntheticBindings(receipt.scopes);
const screen = (rows,prior=empty(),shared=empty()) => screenJointExclusions(receipt,rows,[prior,shared]);

test('upcoming IDs can exclude a meeting before map IDs appear; missing schedule stays unknown',()=>{
  const {watch} = jointRehearsalFixture();
  const now = Date.parse(watch.checkedAt);
  const inventory = {...empty(),pandaScoreMeetingIds:['1000'],mapIds:['1001']};
  watch.reviews[1].slots = [];
  watch.reviews[1].status = 'no_provider_stage_candidates';
  const [a,b] = screenUpcomingMeetings(watch,[inventory],now).editions;
  assert.deepEqual(a.excludedIds,['1000']);
  assert.equal(a.awaitingMapBindings,12);
  assert.equal(b.excludedIds,null);
  assert.equal(b.observedSeries,null);
  assert.equal(screenUpcomingMeetings(watch,[inventory],now+86400001).editions[0].excludedIds,null);
});

test('one map from either edition excludes exactly its whole series at any map position',()=>{
  for (const index of [0,13]) for (const position of [0,1,2]) {
    const rows = bindings(), map = rows[index].mapIds[position];
    const result = screen(rows,empty(),{...empty(),mapIds:[map]});
    assert.equal(result.observedMaps,75);
    assert.equal(result.candidateMaps,72);
    assert.equal(result.candidateSeries,24);
    assert.deepEqual(result.rows.filter(row=>row.status !== 'candidate').map(row=>row.meetingId),[rows[index].meetingId]);
  }
});

test('both inventories count, and repeated hits only remove one series',()=>{
  const rows = bindings(), [a,b] = rows;
  const result = screen(rows,{...empty(),openDotaSeriesIds:[a.seriesId]},
    {...empty(),mapIds:[a.mapIds[0]],pandaScoreMeetingIds:[a.meetingId,b.meetingId]});
  assert.equal(result.excludedSeries,2);
  assert.equal(result.candidateMaps,69);
  assert.deepEqual(result.rows[0].hits,{nativeMaps:[a.mapIds[0]],openDotaSeries:true,pandaScoreMeeting:true});
});

test('an equal numeric string in a different namespace is not an exposure',()=>{
  const rows = bindings();
  assert.equal(screen(rows,{...empty(),mapIds:[rows[0].meetingId]}).candidateMaps,75);
});

test('future slots await membership and a prior meeting hit still excludes immediately',()=>{
  const [a,b] = bindings();
  const result = screen([{...a,seriesId:null,complete:false,mapIds:[]}],{...empty(),pandaScoreMeetingIds:[b.meetingId]});
  assert.equal(result.scheduledSeries,25);
  assert.equal(result.candidateMaps,0);
  assert.equal(result.pendingSeries,24);
  assert.equal(result.excludedSeries,1);
});

test('partial series with known map exposure is excluded, unexposed partial series waits',()=>{
  const [a,b] = bindings().map(row=>({...row,complete:false,mapIds:row.mapIds.slice(0,1)}));
  const result = screen([a,b],{...empty(),mapIds:a.mapIds});
  assert.deepEqual(result.rows.slice(0,2).map(row=>row.status),['excluded_whole_series','awaiting_membership']);
  assert.throws(()=>screen([{...a,complete:true}]),/incomplete_map_count/);
});

test('conflicting cross-edition membership and foreign slots require correction',()=>{
  const rows = bindings(), a = rows[0], b = rows[13];
  for(const changed of [{...b,mapIds:a.mapIds},{...b,seriesId:a.seriesId},{...b,key:a.key},{...b,meetingId:'999'}]) {
    assert.throws(()=>screen([a,changed]),/duplicate_or_conflicting_membership|meeting_outside_frozen_edition/);
  }
});
