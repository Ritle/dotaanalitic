import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeEventWindow} from '../../tools/research/audit-h3-event-patches.mts';
import {replayPlan,twoWitnessPilots} from '../../tools/research/audit-h3-late-pairs.mts';

function draft(id:number,series:number,start:number,offset:number) {
  const players = [0,1,2,3,4,128,129,130,131,132].map((slot,i) => ({slot,heroId:i+1+offset}));
  return {matchId:String(id),seriesId:String(series),startedAtUs:String(start),completedAtUs:String(start+2),
    players,canonicalPatchId:null,knownAtUs:null};
}
const seriesKey = JSON.stringify(['opendota','2']);
const groups = new Map([[seriesKey,new Set(['2','3'])]]);
const ledger = ['2','3'].map(matchId => ({matchId,seriesKey,window:'validation'}));
const targets = [draft(2,2,20,0),draft(3,2,30,10)];
const history = [draft(1,1,5,0),draft(4,3,8,10)];

test('whole window series can require two different earlier drafts', () => {
  const maps = [...targets,...history];
  const window = analyzeEventWindow(maps,ledger,groups,'validation');
  assert.equal(window.sameEventPairsBeforePatch.wholeObservedSeries,1);
  assert.equal(window.pilots.length,0);
  const [pilot] = twoWitnessPilots(maps,ledger,groups,new Map([['1','100']]));
  assert.deepEqual(pilot?.earlierMatchIds,['4','1']);
  assert.deepEqual(pilot?.requiredHeaderIds,['4','2','3']);
});
test('does not combine disjoint time windows, known builds, or history ending on the first cutoff', () => {
  assert.throws(() => twoWitnessPilots([...targets,...history],[ledger[0]!,{...ledger[1]!,window:'calibration'}],
    groups,new Map()),/one period/);
  assert.equal(twoWitnessPilots([...targets,...history],ledger.slice(0,1),groups,new Map()).length,0);
  assert.equal(twoWitnessPilots([...targets,...history],ledger,groups,new Map([['1','100'],['3','101']])).length,0);
  assert.equal(twoWitnessPilots([...targets,history[0]!,draft(4,3,18,10)],ledger,groups,new Map()).length,0);
});
test('single-witness pilot requires every target in the given period and uses only missing headers', () => {
  const maps = [targets[0]!,draft(3,2,30,0),...history];
  const [pilot] = analyzeEventWindow(maps,ledger,groups,'validation').pilots;
  assert.deepEqual(replayPlan(pilot!,new Map([['2','100']])).requiredHeaderIds,['1','3']);
  assert.equal(replayPlan(pilot!,new Map([['2','100'],['1','101']])).knownBuildConflict,true);
  const mixed = [ledger[0]!,{...ledger[1]!,window:'calibration'}];
  assert.equal(analyzeEventWindow(maps,mixed,groups,'validation').pilots.length,0);
});

test('two earlier drafts may supply different pair groups on the same calibration map', () => {
  const picks = (map: ReturnType<typeof draft>, heroes: number[]) =>
    ({...map, players: map.players.map((p,i) => ({...p, heroId: heroes[i]!}))});
  const calibration = ledger.map(t => ({...t, window:'calibration'}));
  const maps = [
    draft(2,2,20,0),
    picks(draft(3,2,30,0), [6,7,8,9,10,1,2,3,4,5]),
    picks(draft(1,1,5,0), [1,2,11,12,13,6,14,15,16,17]),
    picks(draft(4,3,8,0), [6,7,18,19,20,21,22,23,24,25]),
  ];
  assert.equal(analyzeEventWindow(maps,calibration,groups,'calibration').pilots.length,0);
  assert.deepEqual(twoWitnessPilots(maps,calibration,groups,new Map()), [{
    seriesKey, targetMatchIds:['2','3'], earlierMatchIds:['4','1'], requiredHeaderIds:['4','1','2','3'],
  }]);
  const noSecondAlly = picks(maps[3]!, [6,26,18,19,20,21,22,23,24,25]);
  assert.deepEqual(twoWitnessPilots([...maps.slice(0,3),noSecondAlly],calibration,groups,new Map()),[]);
});
