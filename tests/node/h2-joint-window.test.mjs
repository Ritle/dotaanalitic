import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewJointWindow} from '../../tools/research/check-h2-joint-window.mjs';

const now = Date.parse('2026-12-11T02:00:00Z');
const watch = (a = [], b = []) => ({
  format:'h2-future-watch-v1', checkedAt:'2026-12-11T01:28:00.000Z',
  scope:'stage_catalogue_and_not_started_fixtures_only',
  targetOutcomesRequested:false, registrationPerformed:false, scoringPerformed:false,
  reviews:['fissure-2027-january','dreamleague-31'].map((key,i) => {
    const slots = (i ? b : a).map(([matchId,bestOf]) => ({
      matchId,bestOf,status:'not_started',scheduledAt:i ? '2027-01-20T12:00:00.000Z' : '2027-01-09T12:00:00.000Z',
    }));
    return {key,slots,status:slots.length ? 'provider_schedule_pending_official_crosscheck' : 'no_provider_stage_candidates',
      verifiedFirstStart:null,registrationAllowed:false};
  }),
});

test('empty catalogs do not imply zero tournament capacity', () => {
  const report = reviewJointWindow(watch(), now);
  assert.equal(report.pooledObserved,null);
  assert.equal(report.earliestObservedStart,null);
  assert.equal(report.registrationAllowed,false);
  assert.ok(report.editions.every(row => row.observed === null));
  assert.equal(report.floors.series,25);
  assert.equal(report.floors.pairedMaps,50);
  assert.equal(report.floors.pairedCoverage,0.8);
});

test('format ranges are pooled once, and provider start is not a verified cutoff', () => {
  const report = reviewJointWindow(watch([['1',1],['2',2],['3',3]],[['4',5]]), now);
  assert.deepEqual(report.pooledObserved,{series:4,minMaps:8,maxMaps:11,canMeetCountFloors:false});
  assert.equal(report.earliestObservedStart,'2027-01-09T12:00:00.000Z');
  assert.equal(report.verifiedEarliestStart,null);
  assert.equal(report.outcomeCollectionAllowed,false);
});

test('even enough observed fixtures cannot authorize registration or scoring', () => {
  const a = Array.from({length:13},(_,i) => [String(i+1),3]);
  const b = Array.from({length:12},(_,i) => [String(i+14),3]);
  const report = reviewJointWindow(watch(a,b), now);
  assert.deepEqual(report.pooledObserved,{series:25,minMaps:50,maxMaps:75,canMeetCountFloors:true});
  assert.equal(report.registrationAllowed,false);
  assert.equal(report.activationAllowed,false);
  assert.equal(reviewJointWindow(watch(a), now).pooledObserved,null);
});

test('a stale watch does not contribute provisional data', () => {
  const report = reviewJointWindow(watch([['1',3]],[['2',3]]), now + 86400000);
  assert.equal(report.watchStatus,'stale');
  assert.equal(report.pooledObserved,null);
  assert.equal(report.earliestObservedStart,null);
});

test('rejects repeated IDs, invalid series formats and untrusted provenance', () => {
  assert.throws(() => reviewJointWindow(watch([['1',3]],[['1',3]]), now),/duplicate_observed_series/);
  assert.throws(() => reviewJointWindow(watch([['1',4]],[['2',3]]), now),/unusable_watch_slot/);
  assert.throws(() => reviewJointWindow({...watch(),targetOutcomesRequested:true}, now),/invalid_metadata_watch/);
  const invalidWindow = watch([['1',3]],[['2',3]]);
  invalidWindow.reviews[1].slots[0].scheduledAt = '2027-01-09T12:00:00.000Z';
  assert.throws(() => reviewJointWindow(invalidWindow, now),/unusable_watch_slot/);
});
