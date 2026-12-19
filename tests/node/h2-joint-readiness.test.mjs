import test from 'node:test';
import assert from 'node:assert/strict';
import {organizerScheduleFixture} from '../fixtures/h2-organizer-schedules.mjs';
import {summarizeJointReadiness} from '../../tools/research/summarize-h2-joint-readiness.mjs';

const run = ({watch,documents},pandaScoreMeetingIds=[],now=Date.parse(watch.checkedAt)) =>
  summarizeJointReadiness(watch,documents,[{pandaScoreMeetingIds}],now);

test('full schedule counts 299, 300 and 301 maps even when one BO2 is excluded',()=>{
  for (const total of [299,300,301]) {
    const formats = Array(Math.floor(total/2)).fill(2);
    if (total%2) formats.push(1);
    const report = run(organizerScheduleFixture(formats),['1000']);
    assert.equal(report.remaining.maxMaps,total-2);
    assert.deepEqual(report.mapBudget,{limit:300,minMaps:total,maxMaps:total,status:total>300?'exceeded':'within_limit'});
    assert.equal(report.status,total>300?'map_budget_exceeded':'planned_capacity_possible');
    assert.equal(report.registrationPerformed,false);
  }
});

test('a possible overrun is distinct from a guaranteed overrun, including BO5 and both editions',()=>{
  const input = organizerScheduleFixture([...Array(99).fill(3),5]);
  const report = run(input,['1000']);
  assert.equal(report.remaining.maxMaps,299);
  assert.deepEqual(report.mapBudget,{limit:300,minMaps:201,maxMaps:302,status:'at_risk'});
  assert.equal(report.status,'map_budget_at_risk');
  input.documents['dreamleague-31'].review.publication='partial';
  assert.equal(run(input).mapBudget,null);
  assert.equal(run(input).status,'schedule_unconfirmed');
});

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
  assert.equal(report.mapBudget,null);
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

test('a pending DL31 qualifier leaves the slot count intact, a missing fixture blocks joint capacity',()=>{
  const input=organizerScheduleFixture(Array(26).fill(3));
  const key='dreamleague-31';
  const slots=input.watch.reviews.find(event=>event.key===key).slots;
  input.documents[key].review.fixtures[0].teamIds=['1'];
  slots[0].teamIds=['1'];

  const pending=run(input);
  assert.equal(pending.editions.find(e=>e.schedule.key===key).schedule.status,'times_match_teams_pending');
  assert.equal(pending.status,'planned_capacity_possible');
  assert.equal(pending.remaining.series,26);
  assert.equal(pending.independenceEstablished,false);
  assert.equal(pending.registrationPerformed,false);

  // The other 25 rows meet the count floor but cannot establish a complete schedule.
  slots.shift();
  const missing=run(input);
  assert.equal(missing.editions.find(e=>e.schedule.key===key).schedule.status,'schedule_disagrees');
  assert.equal(missing.status,'schedule_unconfirmed');
  assert.equal(missing.earliestCorroboratedStart,null);
  assert.equal(missing.mapBudget,null);
  assert.equal(missing.registrationPerformed,false);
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
