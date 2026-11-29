import assert from 'node:assert/strict';
import {test} from 'node:test';
import {evaluateCoverage,priorRematches} from '../../tools/research/bo3-rematch-coverage.mjs';

const keys=['1/2/3/4/5','6/7/8/9/10'];
const target={id:'10',keys,cutoff:'1779011705000000'};
const earlier={id:'1',league:'20',keys:[...keys].reverse(),end:'1779011704999999'};

test('matches both fives across side switches and enforces the strict completion cutoff',()=>{
  const history=[
    earlier,
    {...earlier,id:'2',keys:[keys[0],'6/7/8/9/11']},
    {...earlier,id:'3',keys:[keys[0],null]},
    {...earlier,id:'4',end:target.cutoff},
    {...earlier,id:'5',end:'1779011705000001'},
    {...earlier,id:target.id}
  ];
  assert.deepEqual(priorRematches(target,history),['1']);
  assert.deepEqual(priorRematches(target,history,new Set(['20'])),[]);
});

test('rejects a modified parent report before using any rows',()=>{
  assert.throws(()=>evaluateCoverage(Buffer.from('{}')),{code:'ERR_ASSERTION'});
});
