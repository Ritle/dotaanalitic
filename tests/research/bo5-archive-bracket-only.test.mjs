import assert from 'node:assert/strict';
import test from 'node:test';
import {replay,summarize,verifyFinal} from '../../tools/research/bo5-archive-bracket-only.mjs';

const iso=n=>new Date(n*1000).toISOString();
const target={series:'201',league:'9',start:iso(100),maps:['1','2','3']};
const series=[{id:'201',start:100,type:2,maps:target.maps}];
const maps=target.maps.map((id,i)=>({id,league:'9',series:'201',start:100+i*20,duration:10}));

test('the final end is the end of its last map; a reused league or tied latest start has no verified edition end',()=>{
  assert.equal(verifyFinal(target,series,maps.toReversed()).endedAt,iso(150));
  for(const start of [100,900]){
    const clock=verifyFinal(target,[...series,{id:'202',start}],maps);
    assert.equal(clock.finalEndedAt,iso(150));
    assert.equal(clock.endedAt,null);
  }
  assert.throws(()=>verifyFinal(target,series,maps.slice(1)));
  assert.throws(()=>verifyFinal(target,series,[maps[0],{...maps[1],start:109},maps[2]]));
});

test('an additional final can be scored without supplying its result to later predictions',()=>{
  const row=(series,group,start,stage,upperWon,original)=>({series,edition:group,group,start:iso(start),stage,upperWon,original});
  const rows=[row('1','A',10,'main',true,false),row('2','B',21,'main',false,false),
    row('3','C',25,'qualifier',false,true),row('4','C',30,'main',false,true)];
  const run=replay(rows,{A:{endedAt:iso(20)},B:{endedAt:null},C:{endedAt:iso(40)}});
  assert.deepEqual(run.map(r=>r.training),[[],['1'],[],['1']]);
  const s=summarize(run.filter(r=>r.original));
  assert.equal(s.withHistory,1);
  assert.equal(s.branch.n,2);
  assert.equal(s.branch.accuracyN,1);
  assert.equal(s.branch.correct,0);
  assert.equal(s.neutral.brier,0.25);
});
