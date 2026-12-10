import assert from 'node:assert/strict';
import test from 'node:test';
import {witnessGroups} from '../../tools/research/check-2023-dpc-background-receipts.mjs';

const players=Array.from({length:10},(_,i)=>String(i+1));
const counts=(xs,n)=>Object.fromEntries(xs.map(x=>[x,n]));
const group=(seriesId,maps,completedAt,counts)=>({seriesId,maps,completedAt,counts});
const two=counts(players,2);

test('keeps every sibling of each selected series while reaching the floor for all ten players', ()=>{
  const a=group('21',['51','52','53'],101,two);
  const b=group('22',['54','55','56'],110,counts(players,3));
  const result=witnessGroups(players,[a,b],5);
  assert.deepEqual(result.unfilled,{});
  assert.deepEqual(result.chosen.map(x=>x.seriesId),['22','21']);
  assert.deepEqual(result.chosen[1].maps,['51','52','53']);
});

test('one player with insufficient earlier groups prevents a coverage claim', ()=>{
  const a=group('21',['51','52','53'],101,counts(players.slice(0,9),3));
  const b=group('22',['54','55'],110,two);
  const result=witnessGroups(players,[a,b],5);
  assert.deepEqual(result.unfilled,{'10':3});
});

test('ties prefer fewer maps, earlier completion and then numeric series ID', ()=>{
  const rows=[group('31',['51','52','53'],90,two),group('30',['54','55'],101,two),
    group('100',['56','57'],100,two),group('90',['58','59'],100,two)];
  assert.equal(witnessGroups(players,rows,2).chosen[0].seriesId,'90');
});
