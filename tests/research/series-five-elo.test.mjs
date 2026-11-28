import assert from 'node:assert/strict';
import test from 'node:test';
import {buildTimeline, compare} from '../../tools/research/series-five-elo.mjs';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';

function series(id,start,end,keys,winner) {
  return {id,start:String(start),end:String(end),teams:['A','B'],keys,winner};
}

test('one result per series, only after completion; reverse sides or replace a player',()=>{
  const lookup=buildTimeline([series('1',1,9,['fiveA','fiveB'],'B')]);
  assert.equal(lookup(['fiveA','fiveB'],'9').probability,null);
  const scored=lookup(['fiveA','fiveB'],'10');
  assert.deepEqual(scored.used,[['1'],['1']]);
  assert.deepEqual(scored.ratings,[1484,1516]);
  assert.equal(scored.probability,eloLink(-32));
  assert.equal(lookup(['fiveB','fiveA'],'10').probability,eloLink(32));
  assert.equal(lookup(['fiveA-changed','fiveB'],'10').probability,null);
});

test('expected score is frozen before start even when another result arrives at that instant or later',()=>{
  for (const start of [4,5]) {
    const first=series('1',1,5,['x','y'],'A'), overlap=series('2',start,7,['x','z'],'B');
    const later=series('3',8,9,['x','y'],'A');
    const lookup=buildTimeline([later,overlap,first]);
    assert.deepEqual(lookup(['x','y'],'8').ratings,[1500,1484]);
    assert.equal(lookup(['x','y'],'10').ratings[0],1500+32*(1-eloLink(16)));
  }
});

test('duplicate results fail closed; ties count towards losses and calibration but have no favorite',()=>{
  const s=series('1',1,2,['x','y'],'A');
  assert.throws(()=>buildTimeline([s,s]),/duplicate/);
  const sample=[{depth:[1,2],winner:'A',fiveProbability:0.5,playerProbability:0.6},
    {depth:[0,2],winner:'B',fiveProbability:null,playerProbability:0.7}];
  const r=compare(sample,1);
  assert.equal(r.eligible,1);
  assert.equal(r.five.ties,1);
  assert.equal(r.five.accuracy,null);
  assert.equal(r.five.brier,0.25);
  assert.equal(r.five.ece,0.5);
  assert.equal(r.players.correct,1);
  assert.equal(compare(sample,3).bothErrorsLower,null);
});
