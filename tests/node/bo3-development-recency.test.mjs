import test from 'node:test';
import assert from 'node:assert/strict';
import {freshRating,playerAges,summarizeComparison} from '../../tools/research/bo3-development-recency.mjs';

const day=86400000000n;
const member=(playerId,accountId)=>({playerId,accountId});
const alpha=member('1','11'),beta=member('2','22');
const history=new Map([
  ['old',{completedAtUs:String(day),teamA:[alpha],teamB:[beta]}],
  ['new',{completedAtUs:String(2n*day),teamA:[beta],teamB:[]}],
  ['ignored',{completedAtUs:String(4n*day),teamA:[alpha],teamB:[]}]
]);
test('decay contracts either side of the prior equally, with one fixed half-life',()=>{
  assert.equal(freshRating(1700,0),1700);assert.equal(freshRating(1700,90),1600);
  assert.equal(freshRating(1300,90),1400);assert.equal(freshRating(1700,180),1550);
  assert.equal(freshRating(1500,365),1500);
  assert.throws(()=>freshRating(1500,-1));assert.throws(()=>freshRating(NaN,0));
});
test('last eligible completion follows a player across sides and ignores maps outside the accepted list',()=>{
  assert.deepEqual(playerAges(5n*day,['new','old'],history,[alpha,beta]),[4,3]);
  assert.throws(()=>playerAges(2n*day,['new'],history,[beta]),/at or after/);
  assert.throws(()=>playerAges(day,['new'],history,[beta]),/at or after/);
  assert.throws(()=>playerAges(5n*day,['old'],history,[member('1','999')]),/without prior/);
});
test('changes in coverage never put an unpaired outcome into the loss comparison',()=>{
  const original={status:'ready',difference:40,adjusted:40,ages:Array(10).fill(90)};
  const expanded={status:'ready',difference:10,adjusted:5,ages:Array(10).fill(20)};
  const batch=summarizeComparison([{original,expanded,added:2,removed:0,teamAWon:true},
    {original:{status:'unavailable'},expanded,teamAWon:false},{reasons:['INCOMPLETE_MEMBERSHIP']}]);
  assert.equal(batch.played,3);assert.equal(batch.paired,1);assert.equal(batch.expandedReady,2);
  assert.equal(batch.shorterGap,10);assert.equal(batch.freshness.original.seriesAnyOver30,1);
  assert.equal(batch.freshness.expanded.seriesAnyOver30,0);
  assert.equal(batch.scores.recency90.n,1);assert.equal(batch.scores.constant.brier,0.25);
  const empty=summarizeComparison([]);assert.equal(empty.scores.recency90.brier,null);
  assert.equal(empty.freshness.expanded.medianDays,null);
});
