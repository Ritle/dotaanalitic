import assert from 'node:assert/strict';
import test from 'node:test';
import {assignSeries,editionTeamBindings} from '../../tools/research/reconcile-universe4-schedule.mjs';

const start = Date.parse('2025-03-23T12:00:00Z');
const maps = [{start,end:start+1000},{start:start+2000,end:start+3000}];
const groups = new Map([
  ['11',{sides:[['1','native a'],['2','b']],maps}],
  ['12',{sides:[['1','native a'],['3','c']],maps}]
]);
const fixtures = [
  {meetingId:'41',labels:['a','b'],candidates:['11','12']},
  {meetingId:'42',labels:['a','c'],candidates:['11','12']}
];

test('requires distinct literal opponents for a tournament-only label', () => {
  const {names,witnesses} = editionTeamBindings(fixtures,groups);
  assert.equal(names.get('a'),'1');
  assert.equal(witnesses.a.anchors.length,2);
  assert.equal(assignSeries(fixtures[0],groups,names).seriesId,'11');
  assert.throws(() => editionTeamBindings([fixtures[0],{...fixtures[0],meetingId:'43'}],groups),/distinct opponent/);
});

test('clock discrepancies require literal teams, same date, map count, and a unique overlapping meeting', () => {
  const m = {labels:['native a','b'],candidates:[],status:'time_unresolved',gameCount:2,
    date:'2025-03-23',begin:start+500,end:start+4000};
  const names = new Map([['native a','1'],['a','1'],['b','2']]);
  assert.equal(assignSeries(m,groups,names).seriesId,'11');
  for (const change of [{date:'2025-03-24'},{gameCount:3},{begin:start+3500},
    {status:'technical'},{labels:['a','b']}]) {
    assert.throws(() => assignSeries({...m,...change},groups,names),/membership/);
  }
  assert.throws(() => assignSeries(m,new Map([...groups,['13',groups.get('11')]]),names),/membership/);
});
