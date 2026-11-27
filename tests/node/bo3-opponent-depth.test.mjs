import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectSeries, twoGroupContributions} from '../../tools/research/bo3-opponent-depth.mjs';
import {replayRolling} from '../../tools/research/bo3-rolling-core.mjs';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';

const side = n => Array.from({length:5},(_,i)=>({playerId:String(n+i),accountId:String(100+n+i)}));
const a=side(1), b=side(6), c=side(11), d=side(16);
const map = (id,start,end,teamA,teamB,teamAWon=true)=>({matchId:String(id),seriesKey:'s'+id,
  startedAtUs:String(start),completedAtUs:String(end),teamA,teamB,teamAWon,isPro:true});
const target = {teamA:a,teamB:b,seriesKey:'target',mapIds:['90'],cutoffAtUs:'1000'};
const used = Array.from({length:5},(_,i)=>map(1+i,1+2*i,2+2*i,a,b,i%2===0));
const run = (base,adds)=>{
  const forecast=maps=>eloLink(replayRolling(maps,[],target).difference);
  return inspectSeries({target,used:base,additions:adds,reasons:[],before:forecast(base),after:forecast([...base,...adds])});
};
test('counts only completed maps before start and freezes mixed opponents from both historical sides',()=>{
  const partial=Array.from({length:4},(_,i)=>map(11+i,21+2*i,22+2*i,c,d));
  const equalEnd=map(20,45,50,c,d);
  const mixed=map(21,50,65,a,[...c.slice(0,4),b[0]]);
  const later=map(22,75,85,a,c,false);
  const row=run([...used,...partial,equalEnd],[later,mixed]);
  const [first,last]=row.maps;
  assert.equal(first.id,'21'); assert.equal(first.group,'mixed');
  const [radiant,dire]=first.sides;
  assert.deepEqual(radiant.opponents.map(p=>p.priorMaps).sort(),[4,4,4,4,5]);
  assert.equal(radiant.participants.length,5);
  assert.equal(dire.participants.length,1);
  assert.equal(dire.short,false); assert.equal(dire.won,false); assert(dire.eloPerPlayer<0);
  assert.equal(last.group,'established');assert.equal(last.sides[0].won,false);
  assert.equal(row.maps.at(-1).pAfter,row.all);
  assert(Math.abs(row.maps.reduce((v,m)=>v+m.pAfter-m.pBefore,0)-(row.all-row.base))<1e-12);
});
test('one-sided history counts the opposing five only and preserves the unchanged comparison',()=>{
  const unknown=map(30,50,60,c,a,false);
  const row=run(used,[unknown]);
  assert.equal(row.maps[0].group,'short');
  assert.equal(row.maps[0].sides[0].won,true);
  assert(row.maps[0].sides[0].eloPerPlayer>0);
  assert.equal(row.establishedOnly,row.base);assert.equal(row.shortOnly,row.all);
  assert.deepEqual(run(used,[]).maps,[]);
});
test('equal completion times use numeric IDs and swapping target sides reverses the probability shifts',()=>{
  const adds=[map(101,50,60,a,c),map(99,50,60,b,d)];
  const direct=run(used,adds);
  const reversed={...target,teamA:b,teamB:a};
  const forecast=maps=>eloLink(replayRolling(maps,[],reversed).difference);
  const swap=inspectSeries({target:reversed,used,additions:adds.toReversed(),reasons:[],
    before:forecast(used),after:forecast([...used,...adds])});
  assert.deepEqual(direct.maps.map(m=>m.id),['99','101']);
  assert.deepEqual(swap.maps.map(m=>m.id),['99','101']);
  for(const [i,m] of swap.maps.entries()) {
    assert.equal(m.group,direct.maps[i].group);
    assert(Math.abs(m.pAfter+direct.maps[i].pAfter-1)<1e-12);
  }
});
test('two-group attribution divides interaction symmetrically with additive signed losses',()=>{
  assert.deepEqual(twoGroupContributions(1,3,2,6),{short:3,established:2});
  assert.deepEqual(twoGroupContributions(1,1,2,2),{short:0,established:1});
});
