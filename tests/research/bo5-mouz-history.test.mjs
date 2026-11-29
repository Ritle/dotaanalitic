import assert from 'node:assert/strict';
import test from 'node:test';
import {selectSeries,terminalQuery} from '../../tools/research/bo5-mouz-history.mjs';

const group=(series,end,bound,accounts,reasons=[])=>({series,end,bound,reasons,
  maps:accounts.map((ids,i)=>({id:series+'-'+i,accounts:ids}))});

test('a verified older series takes priority, then the latest complete useful series fills the remaining slots',()=>{
  const groups=[group('2',200,false,[['A','B'],['B']]),group('1',100,true,[['A'],['A']]),
    group('3',300,false,[['A'],['B']],['REGISTERED_MEMBER']),group('4',90,false,[['A'],['B']])];
  assert.deepEqual(selectSeries(groups,[{account:'A',shortage:2},{account:'B',shortage:2}]).map(g=>g.series),['1','2']);
});

test('a substitution earns history only on maps actually played',()=>{
  const groups=[group('1',200,true,[['A'],['B']]),group('2',100,true,[['B'],['B']])];
  assert.deepEqual(selectSeries(groups,[{account:'B',shortage:2}]).map(g=>g.series),['1','2']);
});

test('terminal query requires distinct numeric series identifiers',()=>{
  assert.throws(()=>terminalQuery(['1','1']));
  assert.throws(()=>terminalQuery(['1.5']));
  assert.throws(()=>terminalQuery([]));
});
