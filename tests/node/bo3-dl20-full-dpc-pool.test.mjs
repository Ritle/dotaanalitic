import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcileSplitGroups,remainingScope} from '../../tools/research/prepare-dl20-full-dpc-pool.mjs';

const first={seriesId:'21',mapIds:['7000000001','7000000002']};
const next={seriesId:'22',mapIds:['7000000003','7000000004']};
const other={seriesId:'23',mapIds:['7000000005','7000000006']};

test('reuses verified groups and requests only complete remaining series', ()=>{
  assert.deepEqual(remainingScope([first,next,other],first.mapIds,new Set()),{
    pending:[...next.mapIds,...other.mapIds],skipped:[]});
});

test('excludes a whole group when one sibling is on the protected list', ()=>{
  assert.deepEqual(remainingScope([first,next,other],first.mapIds,new Set([next.mapIds[1]])),{
    pending:other.mapIds,skipped:['22']});
});

test('refuses partially reused groups, known maps on a new holdout and duplicate keys', ()=>{
  assert.throws(()=>remainingScope([first,next],[first.mapIds[0]],new Set()),/partial/);
  assert.throws(()=>remainingScope([first,next],first.mapIds,new Set([first.mapIds[0]])),/now on exclusion/);
  assert.throws(()=>remainingScope([first,{...next,mapIds:[...next.mapIds,first.mapIds[0]]}],[],new Set()),/duplicate/);
});

const split=[
  {seriesId:'31',leagueId:'41',mapIds:['7000000007'],completedAt:1},
  {seriesId:'32',leagueId:'41',mapIds:['7000000008'],completedAt:2}
];
const pair={leagueId:'41',nativeSeriesIds:['31','32'],url:'https://example.test/',groupKey:'0_10'};
const proof={url:pair.url,groupKey:pair.groupKey,mapIds:['7000000008','7000000007'],
  fetchedAt:'2026-12-10T00:00:00Z',bodySha256:'a'.repeat(64)};
const projection={format:'spectral-series-membership-projection-v1',groups:[proof]};

test('preserves the original IDs when combining exactly two audited native groups', ()=>{
  assert.deepEqual(reconcileSplitGroups([first,...split],[pair],projection,proof.mapIds),[first,{
    seriesId:'dpc-reconciled:41:31:32',leagueId:'41',nativeSeriesIds:['31','32'],
    mapIds:['7000000007','7000000008'],completedAt:2,membershipSource:proof
  }]);
});

test('rejects a missing, extra, cross-league or protected archive map', ()=>{
  for(const mapIds of [[proof.mapIds[0]],[...proof.mapIds,'7000000009']]){
    assert.throws(()=>reconcileSplitGroups(split,[pair],{...projection,groups:[{...proof,mapIds}]},proof.mapIds),
      /exactly the planned maps/);
  }
  assert.throws(()=>reconcileSplitGroups(split,[{...pair,leagueId:'42'}],projection,proof.mapIds),/invalid native groups/);
  assert.throws(()=>reconcileSplitGroups(split,[pair],projection,proof.mapIds.slice(1)),/excluded/);
});
