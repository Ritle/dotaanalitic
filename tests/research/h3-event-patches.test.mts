import assert from 'node:assert/strict';
import test from 'node:test';
import {eventCoverage} from '../../tools/research/audit-h3-event-patches.mts';

const players = [0,1,2,3,4,128,129,130,131,132].map((slot,i) => ({slot, heroId:i+1}));
const draft = (matchId:string, seriesId:string, start:number, end:number) => ({
  matchId,seriesId,startedAtUs:String(start),completedAtUs:String(end),players,
  canonicalPatchId:null,knownAtUs:null,
});
const seriesKey = JSON.stringify(['opendota','2']);
const targets = ['2','3'].map(matchId => ({matchId,seriesKey,window:'train'}));
const groups = new Map([[seriesKey,new Set(['2','3'])]]);
const series = [draft('2','2',15,25),draft('3','2',35,45)];

test('one earlier map can supply both blocks for both maps of a training series', () => {
  const r = eventCoverage([...series,draft('1','1',1,10)],targets,groups);
  assert.deepEqual(r.firstTrainingPilot,{seriesKey,targetMatchIds:['2','3'],earlierMatchId:'1'});
  assert.equal(r.sameEventPairsBeforePatch.wholeObservedSeries,1);
});
test('equal completion cutoff and another map in the target series cannot support a whole series', () => {
  const r = eventCoverage([draft('1','1',1,15),...series],targets,groups);
  assert.deepEqual(r.sameEventPairsBeforePatch,{maps:1,wholeObservedSeries:0,mapsInWholeSeries:0});
  assert.equal(r.firstTrainingPilot,null);
});
test('preserves series membership outside the target set and excludes validation pilots', () => {
  const maps = [draft('1','1',1,10),...series];
  assert.equal(eventCoverage(maps,targets.slice(0,1),groups).firstTrainingPilot,null);
  const mixed = [targets[0]!,{...targets[1]!,window:'validation'}];
  assert.equal(eventCoverage(maps,mixed,groups).trainingSeriesWithCommonWitness,0);
});
test('different earlier witnesses for different drafts do not form a common witness', () => {
  const shifted = players.map(p => ({...p,heroId:p.heroId+10}));
  const maps = [draft('1','1',1,10),{...draft('4','4',3,12),players:shifted},
    series[0]!,{...series[1]!,players:shifted}];
  const r = eventCoverage(maps,targets,groups);
  assert.equal(r.sameEventPairsBeforePatch.wholeObservedSeries,1);
  assert.equal(r.firstTrainingPilot,null);
});
