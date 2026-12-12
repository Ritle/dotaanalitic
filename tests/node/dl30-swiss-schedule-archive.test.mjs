import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {projectSchedule} from '../../tools/research/collect-series-upcoming-stages.mjs';
import {summarizeSwissSchedule} from '../../tools/research/review-dl30-swiss-schedule-archive.mjs';

const stages = [{id:'901',round:1},{id:'902',round:2}];
const scope = {leagueId:'4125',editionId:'700',stages,
  windowStart:'2026-12-01T10:00:00.000Z',windowEnd:'2026-12-09T00:00:00.000Z'};

function fixture(id,stage,scheduledAt,teamIds) {
  return {id,league_id:4125,serie_id:700,tournament_id:Number(stage.id),videogame:{slug:'dota-2'},
    status:'not_started',scheduled_at:scheduledAt,number_of_games:3,
    opponents:teamIds.map(id=>({type:'Team',opponent:{id}}))};
}

function observation(operationId,stage,observedAt,raw) {
  return {operationId,stageId:stage.id,observedAt,status:'swiss_schedule_page_verified',
    bodySha256:createHash('sha256').update(JSON.stringify(raw)).digest('hex'),
    matches:projectSchedule(raw,scope,stage.id,Date.parse(observedAt)).map(match=>({...match,round:stage.round}))};
}

test('a later Swiss round gains a pair without duplicating matches or backdating the pair',()=>{
  const [first,second] = stages;
  const firstSlot = fixture(701,first,'2026-12-02T11:00:00.000Z',[12,11]);
  const secondStart = '2026-12-03T11:00:00.000Z';
  const firstPoll = observation('op-1',first,'2026-12-02T08:00:00.000Z',[firstSlot]);
  const empty = observation('op-2',second,'2026-12-02T08:01:00.000Z',[]);
  const repeatFirst = observation('op-3',first,'2026-12-02T09:00:00.000Z',[firstSlot]);
  const oneTeam = observation('op-4',second,'2026-12-02T21:00:00.000Z',[fixture(702,second,secondStart,[11])]);
  const pair = observation('op-5',second,'2026-12-02T22:00:00.000Z',[fixture(702,second,secondStart,[11,13])]);
  const postponed = observation('op-6',second,'2026-12-03T08:00:00.000Z',[
    fixture(702,second,'2026-12-03T12:00:00.000Z',[13,11])]);
  const unverified = {...pair,operationId:'op-7',observedAt:'2026-12-02T20:00:00.000Z',status:'swiss_schedule_page_unverified'};

  const waiting = summarizeSwissSchedule([firstPoll,empty,repeatFirst]);
  assert.equal(waiting.uniqueMatchCount,1);
  assert.deepEqual(waiting.roundCounts,[1,0,0,0,0,0]);
  const beforePair = summarizeSwissSchedule([firstPoll,empty,oneTeam]);
  assert.equal(beforePair.matches[1].firstObservedAt,oneTeam.observedAt);
  assert.equal(beforePair.matches[1].firstPairObservedAt,null);

  const report = summarizeSwissSchedule([postponed,unverified,repeatFirst,pair,oneTeam,empty,firstPoll,pair]);
  assert.equal(report.uniqueMatchCount,2);
  assert.deepEqual(report.roundCounts,[1,1,0,0,0,0]);
  assert.equal(report.operations.length,7);
  assert.equal(report.operations.find(op=>op.operationId==='op-5').bodySha256,pair.bodySha256);
  const [initial,updated] = report.matches;
  assert.equal(initial.firstObservedAt,firstPoll.observedAt);
  assert.equal(initial.firstPairObservedAt,firstPoll.observedAt);
  assert.equal(updated.firstObservedAt,oneTeam.observedAt);
  assert.equal(updated.firstPairObservedAt,pair.observedAt);
  assert.deepEqual(updated.observations.map(o=>[o.operationId,o.observedAt,o.scheduledAt,o.teamIds]),[
    ['op-4',oneTeam.observedAt,secondStart,['11']],
    ['op-5',pair.observedAt,secondStart,['11','13']],
    ['op-6',postponed.observedAt,'2026-12-03T12:00:00.000Z',['11','13']]
  ]);
  assert.equal(report.denominatorVerified,false);
  assert.throws(()=>summarizeSwissSchedule([pair,{...pair,observedAt:postponed.observedAt}]),
    /swiss_schedule_operation_changed/);
});

test('a reused meeting ID remains one unresolved match when provider rounds conflict',()=>{
  const start = '2026-12-03T11:00:00.000Z';
  const pages=stages.map((stage,index)=>observation('op-'+index,stage,'2026-12-02T08:00:00.000Z',[
    fixture(701,stage,start,[11,12])]));
  const report=summarizeSwissSchedule(pages);
  assert.equal(report.uniqueMatchCount,1);
  assert.equal(report.unresolvedMatchCount,1);
  assert.equal(report.matches[0].roundConflict,true);
  assert.deepEqual(report.roundCounts,[0,0,0,0,0,0]);
});
