import test from 'node:test';
import assert from 'node:assert/strict';
import {organizerScheduleFixture} from '../fixtures/h2-organizer-schedules.mjs';
import {summarizeJointReadiness} from '../../tools/research/summarize-h2-joint-readiness.mjs';

const run = ({watch,documents},pandaScoreMeetingIds=[],now=Date.parse(watch.checkedAt)) =>
  summarizeJointReadiness(watch,documents,[{pandaScoreMeetingIds}],now);

test('one known meeting leaves 24 candidate series and at most 72 planned maps',()=>{
  const input = organizerScheduleFixture();
  const report = run(input,['1000']);
  assert.equal(report.status,'insufficient_planned_capacity');
  assert.deepEqual(report.remaining,{series:24,minMaps:48,maxMaps:72});
  assert.deepEqual(report.excluded,{series:1,minMaps:2,maxMaps:3});
  assert.deepEqual(report.deficits,{series:1,maps:0,coverage:false});
  assert.equal(report.maxPairedCoverage,72/74);
  assert.equal(report.earliestCorroboratedStart,'2027-01-09T12:00:00.000Z');
  assert.equal(report.registrationPerformed,false);
  assert.equal(run(input).status,'planned_capacity_possible');
});

test('coverage keeps excluded maps in the denominator',()=>{
  const input = organizerScheduleFixture();
  const excludedIds = input.watch.reviews[0].slots.slice(0,8).map(slot=>slot.matchId);
  const report = run(input,excludedIds);
  assert.equal(report.maxPairedCoverage,51/67);
  assert.deepEqual(report.deficits,{series:8,maps:0,coverage:true});
});

test('one missing provider edition yields unknown combined capacity',()=>{
  const input = organizerScheduleFixture();
  Object.assign(input.watch.reviews[1],{slots:[],status:'no_provider_stage_candidates'});
  const report = run(input);
  assert.equal(report.status,'schedule_unconfirmed');
  assert.equal(report.remaining,null);
  assert.equal(report.deficits,null);
  assert.equal(report.editions[0].remaining.series,13);
  assert.equal(report.editions[1].remaining,null);
});

test('provider counts stay provisional when official dates or match times are incomplete',()=>{
  const input = organizerScheduleFixture();
  input.documents['dreamleague-31'].review.publication = 'dates_only';
  const report = run(input,['1000']);
  assert.equal(report.status,'schedule_unconfirmed');
  assert.equal(report.remaining.series,24);
  assert.equal(report.deficits,null);
  assert.equal(report.maxPairedCoverage,null);
});

test('stale or already started schedules cannot supply prospective capacity',()=>{
  const input = organizerScheduleFixture();
  const {watch} = input;
  assert.equal(run(input,[],Date.parse(watch.checkedAt)+86400001).remaining,null);
  watch.checkedAt='2027-01-09T10:00:00.000Z';
  const reached = run(input,[],Date.parse('2027-01-09T12:00:00Z'));
  assert.equal(reached.remaining,null);
  assert.equal(reached.earliestCorroboratedStart,null);
});
