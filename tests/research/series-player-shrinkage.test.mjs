import assert from 'node:assert/strict';
import test from 'node:test';
import {splitAndScore} from '../../tools/research/series-player-shrinkage.mjs';

const row={id:'1',depth:[1,1],players:0.75,shrunk:0.6875,neutral:0.5,winner:'A'};

test('one or two missing histories stay in the full comparison; partition reconstructs its loss',()=>{
  const rows=[row,{...row,id:'2',depth:[0,4],winner:'B'},{...row,id:'3',depth:[3,0]},
    {...row,id:'4',depth:[0,0],players:0.5,shrunk:0.5}];
  const {all,paired,missing}=splitAndScore(rows);
  assert.deepEqual([all.n,paired.n,missing.n],[4,1,3]);
  assert.equal(all.scores.shrunk.correct,2);
  assert.equal(all.scores.shrunk.ties,1);
  assert.equal(all.scores.neutral.ties,4);
  assert.equal(paired.deltas.players.brier,0.3125**2-0.25**2);
  assert.equal(all.scores.shrunk.brier,(paired.scores.shrunk.brier+3*missing.scores.shrunk.brier)/4);
});

test('scores are side-symmetric, empty slices have no decision, frozen formula is enforced',()=>{
  const direct=splitAndScore([row]), reverse=splitAndScore([{...row,players:0.25,shrunk:0.3125,winner:'B'}]);
  assert.deepEqual(direct.all.deltas,reverse.all.deltas);
  assert.equal(direct.missing.beatsBoth,null);
  assert.equal(direct.missing.scores.shrunk.logLoss,null);
  assert.throws(()=>splitAndScore([row,row]),/duplicate/);
  assert.throws(()=>splitAndScore([{...row,shrunk:0.75}]),/transformation/);
});
