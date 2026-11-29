import assert from 'node:assert/strict';
import test from 'node:test';
import {replay} from '../../tools/research/bo5-archive-bracket-only.mjs';
import {compareStages, stageSummary} from '../../tools/research/bo5-archive-stage-pooling.mjs';

const time = seconds => new Date(seconds * 1000).toISOString();
const row = (series, group, stage, start, upperWon) =>
  ({series, edition:group, group, stage, start:time(start), upperWon});

test('pooled history admits other stages only after edition completion and preserves an exact tie', () => {
  const rows = [
    row('a','A','main',10,true),
    row('b','B','qualifier',20,false),
    row('c','C','qualifier',21,false),
    row('d','C','main',30,true),
    row('e','E','main',41,false)
  ];
  const clocks = {A:{endedAt:time(20)}, B:{endedAt:time(35)}, C:{endedAt:null}, E:{endedAt:time(50)}};
  const frozen = replay(rows, clocks);
  const [, b, c, d, e] = compareStages(frozen, clocks);
  assert.deepEqual(b.pooledTraining, []);
  assert.deepEqual(c.stageTraining, []);
  assert.deepEqual(c.pooledTraining, ['a']);
  assert.equal(c.byStage, 0.5);
  assert(c.pooled > 0.5);
  assert.deepEqual(d.pooledTraining, ['a']);
  assert.deepEqual(e.pooledTraining, ['a','b']);
  assert(e.byStage > 0.5);
  assert.equal(e.pooled, 0.5);
  const result = stageSummary([c,e]);
  assert.deepEqual(result.changedPicks, ['c','e']);
  assert.deepEqual([result.pooled.picks,result.pooled.correct,result.pooled.ties], [1,0,1]);
  assert(stageSummary([]).pooled.brier === null);
  assert.throws(() => compareStages(frozen.map(r => ({...r, probability:0.4})), clocks));
});

test('a reversal counts for the method that picked the actual winner and excludes the target outcome', () => {
  const rows = [
    row('a','A','main',10,false), row('b','B','main',30,false),
    row('c','C','qualifier',50,true), row('d','D','qualifier',70,false)
  ];
  const clocks = {A:{endedAt:time(20)}, B:{endedAt:time(40)}, C:{endedAt:time(60)}, D:{endedAt:null}};
  const last = observations => compareStages(replay(observations, clocks), clocks).at(-1);
  const target = last(rows);
  assert.deepEqual(target.pooledTraining, ['a','b','c']);
  assert.deepEqual(target.stageTraining, ['c']);
  assert(target.pooled < 0.5 && target.byStage > 0.5);
  const summary = stageSummary([target]);
  assert.deepEqual(summary.changedPicks, ['d']);
  assert.equal(summary.pooled.lowerPicks, 1);
  assert.equal(summary.pooled.correct, 1);
  assert.equal(summary.byStage.correct, 0);
  const reversed = last([...rows.slice(0,-1), {...rows.at(-1), upperWon:true}]);
  assert.deepEqual([target.pooled,target.byStage], [reversed.pooled,reversed.byStage]);
});
