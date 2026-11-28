import assert from 'node:assert/strict';
import test from 'node:test';
import {compare,project} from '../../tools/research/series-five-blend.mjs';

const row={id:'1',league:'2',cutoff:'300',depth:[1,3],winner:'B',playerProbability:0.5625,fiveProbability:0.1875};

test('fixed probability mixture changes the favorite; reversing sides preserves both losses',()=>{
  const a=project(row);
  assert.equal(a.blend,0.46875);
  assert.equal(a.shrunk,0.546875);
  const b=project({...row,winner:'A',playerProbability:1-row.playerProbability,fiveProbability:1-row.fiveProbability});
  assert.equal(a.blend+b.blend,1);
  const result=compare([a],1), flipped=compare([b],1);
  assert.deepEqual(result.changedFavorites,{n:1,previousCorrect:0,newCorrect:1});
  assert.equal(result.beatsBothPrimaryControls,true);
  assert.equal(result.beatsShrinkage,true);
  assert.deepEqual(result.deltas,flipped.deltas);
});

test('one missing history excludes the row from every paired control and leaves null metrics',()=>{
  const a=project({...row,depth:[0,5],fiveProbability:null});
  assert.equal(a.blend,null);
  const empty=compare([a],1);
  assert.equal(empty.excluded,1);
  assert.equal(empty.beatsBothPrimaryControls,null);
  assert.equal(empty.scores.players.brier,null);
  assert.equal(compare([project(row)],3).n,0);
  assert.throws(()=>project({...row,depth:[0,5]}));
  assert.throws(()=>project({...row,playerProbability:1.1}));
});

test('neutral inputs produce tied probabilities and equality fails strict improvement',()=>{
  const a=project({...row,playerProbability:0.5,fiveProbability:0.5});
  const r=compare([a],1);
  assert.equal(r.scores.blend.ties,1);
  assert.equal(r.scores.blend.accuracy,null);
  assert.equal(r.deltas.shrunk.logLoss,0);
  assert.equal(r.beatsBothPrimaryControls,false);
});
