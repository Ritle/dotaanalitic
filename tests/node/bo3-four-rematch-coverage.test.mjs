import test from 'node:test';
import assert from 'node:assert/strict';
import {coverageRow,summarize} from '../../tools/research/bo3-four-rematch-coverage.mjs';
const sides=[0,5].map(offset=>Array.from({length:5},(_,i)=>({
  accountId:String(1+offset+i),playerId:String(20+offset+i)
})));
const target={id:'9',league:'17891',cutoff:'100',firstMap:'123',sides,difference:0};
const keys=sides.map(side=>side.map(p=>p.accountId).sort().join('/')).reverse();
test('counts only earlier complete opponent lineups outside all four target editions',()=>{
  const base={id:'1',league:'2',end:'99',keys};
  const row=coverageRow(target,[base,{...base,id:'3',end:'100'},{...base,id:'4',league:'18358'},
    {...base,id:'5',keys:[null,keys[0]]}]);
  assert.deepEqual([row.earlierArchiveSeries,row.eligibleHistorySeries,row.prior],[3,1,['1']]);
  const absent=coverageRow(target,[]);
  assert.equal(summarize([absent]).commonBands,0);
  assert.equal(summarize([absent,row]).commonBands,0);
  const unmatched=coverageRow(target,[{...base,keys:['different',keys[0]]}]);
  assert.equal(summarize([absent,row,unmatched]).commonBands,1);
  assert.deepEqual(summarize([absent,row,unmatched]).bins[50],{covered:1,other:1,noSource:1});
  assert.equal(absent.probabilityA,.5);
});
test('rejects a shared identity across teams and unavailable Elo',()=>{
  assert.throws(()=>coverageRow({...target,sides:[sides[0],sides[0]]},[]));
  assert.throws(()=>coverageRow({...target,difference:null},[]));
});
