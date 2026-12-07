import assert from 'node:assert/strict';
import test from 'node:test';
import {compareCandidates} from '../../tools/research/review-summer-2021-bracket.mjs';

const anchors=[{teams:['1','2'],nativeTeams:['20','10']},{teams:['3','4'],nativeTeams:['30','40']}];
const candidates=[{seriesId:'111',nativeTeams:['30','10']},{seriesId:'222',nativeTeams:['40','30']}];

test('checks repeated participants without comparing IDs across providers or assigning sides',()=>{
  assert.deepEqual(compareCandidates(['3','1'],candidates,anchors),[
    {seriesId:'111',conflictingAnchors:0},{seriesId:'222',conflictingAnchors:2}
  ]);
});

test('preserves ambiguity when an anchor cannot distinguish the two native pairs',()=>{
  const similar=[...candidates.slice(0,1),{seriesId:'333',nativeTeams:['20','40']}];
  assert.deepEqual(compareCandidates(['1','3'],similar,anchors).map(c=>c.conflictingAnchors),[0,0]);
  assert.throws(()=>compareCandidates(['1','1'],similar,anchors));
  assert.throws(()=>compareCandidates(['1','3'],[{seriesId:'123',nativeTeams:['0','10']}],anchors));
});
