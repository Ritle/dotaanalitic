import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveParallelPair} from '../../tools/research/review-bo3-2023-schedule.mjs';

function sample() {
  const fixtures = [['Old Name','Red Team'],['Blue Team','Green']].map((names,i) => ({
    id:100+i,stage:20,beginAt:'2023-05-01T09:00:00Z',endAt:'2023-05-01T11:00:00Z',
    opponents:names.map((name,j) => ({name,id:10*i+j+1}))
  }));
  const groups = [['green','blueteam'],['redteam','newname']].map((names,i) => ({
    id:String(20+i), teams:names.map((name,j) => ({name,id:String(50+10*i+j)}))
  }));
  return {fixtures,groups};
}

test('resolves two overlapping games after a rename and records corroborating sides independent of provider order', () => {
  const {fixtures,groups} = sample();
  const rows = resolveParallelPair(fixtures,groups);
  assert.deepEqual(rows.map(r => [r.meetingId,r.seriesId,r.matchingOpponentNames]),[['100','21',1],['101','20',2]]);
  assert.deepEqual(resolveParallelPair(fixtures.toReversed(),groups.toReversed()),rows.toReversed());
});

test('rejects weak or contradictory aliases, duplicated teams and non-overlapping fixtures', () => {
  for (const edit of [
    (f,g) => {g[0].teams[0].name='unknown';},
    (f,g) => {g[1].teams[1].name='green';},
    (f,g) => {g[1].teams[0].id=g[0].teams[0].id;},
    (f,g) => {g[1].id=g[0].id;},
    f => {f[0].opponents[0].name='blue team';},
    f => {f[0].opponents[0].id=f[1].opponents[0].id;},
    f => {f[1].stage=99;},
    f => {f[1].beginAt=f[0].endAt;}
  ]) {
    const {fixtures,groups} = sample();
    edit(fixtures,groups);
    assert.equal(resolveParallelPair(fixtures,groups),null);
  }
});
