import assert from 'node:assert/strict';
import test from 'node:test';
import {audit,nextStart,summarizeTiming} from '../../tools/research/bo3-receipt-timing.mjs';

const teamSeries = {edition:'a',id:'origin',teams:['1','2'],end:15n};
const target = (id,start,team,edition='a') => ({id,start,teams:[team,'9'],edition});
test('selects earliest verified start within edition, preserving ties and shared organizations', () => {
  const targets = [target('different-edition',15n,'1','b'),target('origin',20n,'1'),target('overlap',14n,'1'),
    target('tie-b',15n,'3'),target('later',22n,'2'),target('tie-a',15n,'4')];
  assert.deepEqual(nextStart(teamSeries,targets,false),{startUs:'15',seriesIds:['tie-a','tie-b']});
  assert.deepEqual(nextStart(teamSeries,targets,true),{startUs:'22',seriesIds:['later']});
  assert.equal(nextStart({...teamSeries,end:23n},targets,false),null);
});

test('strict cutoff separates absent evidence, late receipts and last series without follow-up', () => {
  const row = {endUs:'9',next:{startUs:'20'},complete:'20',anyMapFetch:'15',matchingLineups:null,
    mapOutcomesVerified:'18',valveMembership:'20'};
  const summary = summarizeTiming([row,{...row,complete:'19'},{...row,next:null}], 'next');
  assert.equal(summary.groups,3);
  assert.equal(summary.withNext,2);
  assert.deepEqual(summary.stages.matchingLineups,{observed:0,timely:0});
  assert.deepEqual(summary.stages.complete,{observed:2,timely:1});
  assert.equal(summarizeTiming([],'next').minGapUs,null);
});

test('requires clocks of every map and exact receipt hashes for the complete group', () => {
  const time = sec => '2026-01-01T00:00:'+String(sec).padStart(2,'0')+'Z';
  const us = sec => String(BigInt(Date.parse(time(sec)))*1000n);
  const ids = ['11','12'];
  const maps = ids.map((id,i) => ({id,startedAt:time(1+i*4),outcome:{status:'verified',teamAId:'5',
    teamAWon:true,completedAt:time(4+i*4),labelVerifiedAt:time(13+i),sourceEvidence:{
      payloadSha256:id.repeat(32),receiptFetchedAt:time(11+i)}}}));
  const groups = new Map([['1',{bestOf:3,teamAId:'5',teamBId:'6',mapIds:ids,maps}],
    ['2',{bestOf:3,teamAId:'6',teamBId:'7',maps:[{startedAt:time(15)}]}]]);
  const inventory = new Map(maps.map(m => [m.id,{outcome:{...m.outcome,labelVerifiedAt:time(18)}}]));
  const expectedMaps = new Map(ids.map(id => [id,id.repeat(32)]));
  const study = {inputs:{corpus:['','c'],expanded:['','e'],valve:['','v']}, editions:{a:{}},
    eligibleGroups:[{seriesKey:'opendota:1',mapIds:ids,edition:'a',completedUs:us(8),confirmedUs:us(18)}],
    rows:[{edition:'a',seriesId:'2',conditional:{}}]};
  const local = {format:'bo3-receipt-local-v1',studyHash:'c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02',
    maps:ids.map(id => ({id,sha:id.repeat(32),anyUs:us(12),matchingUs:us(12)})),journal:{}};
  const makeReport = () => audit({study,groups,inventory,expectedMaps,valve:{a:{fetchedAt:time(10)}}},local);
  const [verified] = makeReport().rows;
  assert.equal(verified.complete,us(14));
  assert.equal(makeReport().all.nextShared.stages.complete.timely,1);
  local.maps[1].matchingUs = us(15);
  assert.equal(makeReport().all.nextShared.stages.complete.timely,0);
  local.maps[1].matchingUs = null;
  assert.equal(makeReport().rows[0].complete,null);
  local.maps[1].sha = 'wrong';
  assert.throws(makeReport);
});
