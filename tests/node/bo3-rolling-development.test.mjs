import assert from 'node:assert/strict';
import test from 'node:test';
import {evidenceMicros,priorSeries,replayRolling} from '../../tools/research/bo3-rolling-core.mjs';
import {summarize} from '../../tools/research/bo3-rolling-development.mjs';
const five=start=>Array.from({length:5},(_,i)=>({playerId:String(i+start),accountId:String(i+start)}));
const a=five(1),b=five(6);
const map=(id,start,end,seriesKey='prior',won=true)=>({matchId:String(id),startedAtUs:String(start),completedAtUs:String(end),
  seriesKey,isPro:true,teamA:a,teamB:b,teamAWon:won});
const target={edition:'E',seriesKey:'target',mapIds:['99','100'],cutoffAtUs:'30',teamA:a,teamB:b};
const history=Array.from({length:5},(_,i)=>map(i+1,1,2,'background',i!==4));
const group={edition:'E',seriesKey:'prior',completed:20n,confirmed:35n,maps:[map(10,10,12),map(11,13,20)]};
test('timestamp conversion never makes a sub-microsecond receipt eligible early',()=>{
  assert.equal(evidenceMicros('1970-01-01T00:00:00.0000121Z'),13n);
  assert.equal(evidenceMicros('1970-01-01T00:00:00.9999999Z'),1000000n);
  assert.equal(evidenceMicros('1970-01-01T00:00:01Z'),1000000n);
});
test('whole prior series requires strictly earlier completion or evidence; never use current, overlapping or another edition',()=>{
  const variants=[group,{...group,edition:'X'},{...group,seriesKey:'target'},{...group,maps:[map(99,1,3)]}];
  const at=(cutoff,mode)=>priorSeries(variants,{...target,cutoffAtUs:String(cutoff)},mode).map(r=>r.release);
  assert.deepEqual(at(13,'at_completion'),[]);assert.deepEqual(at(20,'at_completion'),[]);
  assert.deepEqual(at(21,'at_completion'),[20n]);assert.deepEqual(at(35,'archived_evidence'),[]);
  assert.deepEqual(at(36,'archived_evidence'),[35n]);
});
test('both tournament deltas use the state visible at each start, and an overlapping background map cannot consume a partial series',()=>{
  const simultaneous=map(20,20,25,'background'),overlap=map(21,14,23,'other');
  const base=[...history,simultaneous,overlap],current={group,release:20n};
  // All four later maps start before the first of their results is released (including equality).
  const expected=96+4*2*32*(1-1/(1+10**(-96/400)));
  const actual=replayRolling(base,[current],target);
  assert(Math.abs(actual.difference-expected)<1e-10);
  assert.equal(actual.minimumPlayerMaps,9);assert.equal(actual.addedMaps,2);
  assert.deepEqual(replayRolling(base.toReversed(),[current],target),actual);
  assert(Math.abs(replayRolling(base,[current],{...target,teamA:b,teamB:a}).difference+expected)<1e-10);
});
test('new history can cure only the minimum map count, with identity exclusions preserved',()=>{
  const short=history.slice(0,3),added=[{group,release:20n}];
  assert.equal(replayRolling(short,[],target).difference,null);
  assert(Number.isFinite(replayRolling(short,added,target,['INSUFFICIENT_PLAYER_HISTORY']).difference));
  assert.equal(replayRolling(short,added,target,['IDENTITY_CONFLICT','INSUFFICIENT_PLAYER_HISTORY']).difference,null);
  assert.throws(()=>replayRolling([...history,group.maps[0]],added,target),/duplicate or target/);
  assert.throws(()=>replayRolling([map(99,1,3)],[],target),/duplicate or target/);
  assert.throws(()=>replayRolling(history,[{group,release:30n}],target),/availability window/);
});
test('newly covered series are counted outside the paired losses',()=>{
  const ready={difference:42,addedMaps:0},missing={difference:null,addedMaps:0};
  const stats=summarize([{baseline:ready,conditional:ready,documented:ready,teamAWon:true},
    {baseline:missing,conditional:ready,documented:missing,teamAWon:false},{}]);
  assert.equal(stats.played,3);assert.equal(stats.paired,1);assert.equal(stats.coverage.conditional,2);
  assert.equal(stats.newCoverage.n,1);assert.equal(stats.pairedScores.conditional.correct,1);
  assert.equal(summarize([]).newCoverage.brier,null);
});
