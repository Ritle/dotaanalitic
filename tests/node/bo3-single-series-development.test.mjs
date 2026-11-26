import assert from 'node:assert/strict';
import test from 'node:test';
import {priorSeries,replayRolling} from '../../tools/research/bo3-rolling-core.mjs';
import {beatsBoth,summarizeSingleSeries} from '../../tools/research/bo3-single-series-development.mjs';

const five=n=>Array.from({length:5},(_,i)=>({playerId:String(n+i),accountId:String(n+i+100)}));
const a=five(1),b=five(6),replacement=[...a.slice(0,4),five(11)[0]];
const game=(id,start,end,seriesKey,teamA,teamB,teamAWon)=>({matchId:String(id),startedAtUs:String(start),
  completedAtUs:String(end),seriesKey,isPro:true,teamA,teamB,teamAWon});
const base=Array.from({length:12},(_,i)=>game(i+1,1,2,'bg'+i,i<6?a:replacement,b,i%2===0));
const target={teamA:a,teamB:b,cutoffAtUs:'30',mapIds:['555'],seriesKey:'target',edition:'E'};
const g={edition:'E',seriesKey:'prior',bestOf:3,teamAId:'aa',teamBId:'bb',winnerTeamId:'aa',completed:20n,confirmed:40n,
  radiantByMap:new Map([['51','aa'],['52','bb'],['53','bb']]),
  maps:[game(51,10,11,'prior',a,b,true),game(52,12,13,'prior',b,a,true),game(53,18,20,'prior',b,replacement,false)]};
const evaluate=(group,t=target,history=base,clock='at_completion')=>
  replayRolling(history,priorSeries([group],t,clock),t,[],'per_series');
const near=(x,y)=>assert(Math.abs(x-y)<1e-10,JSON.stringify({x,y}));
test('a 2–1 series applies one update; replacement receives credit only for maps actually played',()=>{
  const result=evaluate(g);
  near(result.difference,16+(4*16+16*2/3)/5);assert.equal(result.minimumPlayerMaps,8);
  assert.deepEqual(result.replacementSeries,['prior']);
  const sub=evaluate(g,{...target,teamA:replacement});
  near(sub.difference,16+(4*16+16/3)/5);assert.equal(sub.minimumPlayerMaps,7);
  assert.deepEqual(evaluate({...g,maps:g.maps.toReversed()}),result);
  near(evaluate(g,{...target,teamA:b,teamB:a}).difference,-result.difference);
});
test('sweep and three-map win use the same delta with stable participants',()=>{
  const sweep={...g,completed:13n,maps:[g.maps[0],{...g.maps[1],teamAWon:false}]};
  const full={...g,maps:[...g.maps.slice(0,2),{...g.maps[2],teamB:a}]};
  near(evaluate(sweep).difference,32);near(evaluate(full).difference,32);
  assert.deepEqual(evaluate(full).replacementSeries,[]);
  assert.equal(evaluate(full).minimumPlayerMaps,evaluate(sweep).minimumPlayerMaps+1);
});
test('later unrelated result can move ratings but cannot change the expectation frozen at series start',()=>{
  const history=[...base,game(80,12,16,'bg-extra',a,b,true)];
  const full={...g,maps:[...g.maps.slice(0,2),{...g.maps[2],teamB:a}]};
  near(evaluate(full,target,history).difference,64);
  near(evaluate(full,{...target,cutoffAtUs:'20'},history).difference,32);
  near(evaluate(full,target,history,'archived_evidence').difference,32);
  near(evaluate(full,{...target,cutoffAtUs:'41'},history,'archived_evidence').difference,64);
});
test('rejects incorrect terminal winner, team side, team switch and extra map after clinch',()=>{
  assert.throws(()=>evaluate({...g,winnerTeamId:'bb'}),/winner/);
  assert.throws(()=>evaluate({...g,radiantByMap:new Map()}),/unbound/);
  assert.throws(()=>evaluate({...g,maps:[g.maps[0],{...g.maps[1],teamA:a,teamB:b},g.maps[2]]}),/switched/);
  assert.throws(()=>evaluate({...g,maps:[g.maps[0],{...g.maps[1],teamAWon:false},g.maps[2]]}),/clinch/);
});
test('extra predictions and targets affected by substitutions have separate denominators',()=>{
  const score=difference=>({difference,addedSeries:[],replacementSeries:[]});
  const row={baseline:score(10),perMap:score(20),perSeries:{...score(40),addedSeries:['s'],replacementSeries:['s']},documented:score(10),teamAWon:true};
  const stats=summarizeSingleSeries([row,{...row,baseline:score(null),documented:score(null),teamAWon:false},{}]);
  assert.equal(stats.played,3);assert.equal(stats.paired.perSeries.n,1);assert.equal(stats.newCoverage.perSeries.n,1);
  assert.equal(stats.bothUpdates.perSeries.n,2);assert.equal(stats.bothUpdates.perSeries.correct,1);
  assert.equal(stats.afterReplacement.perSeries.n,1);assert.equal(stats.distinctPriorSeriesWithReplacements,1);
  assert(beatsBoth(stats));assert(!beatsBoth(summarizeSingleSeries([{...row,perSeries:row.perMap}])));
  assert(!beatsBoth(summarizeSingleSeries([])));
});
