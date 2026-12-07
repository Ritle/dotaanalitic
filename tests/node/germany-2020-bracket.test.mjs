import assert from 'node:assert/strict';
import test from 'node:test';
import {linkedNodes,matchWindows} from '../../tools/research/review-germany-2020-bracket.mjs';

const stage=4908;
const rows=[
  {meetingId:'1',stage,begin:'2020-01-01T10:00:00Z',end:'2020-01-01T11:00:00Z',previousCount:0},
  {meetingId:'2',stage,begin:'2020-01-01T11:00:00Z',end:'2020-01-01T12:00:00Z',previousCount:1},
  {meetingId:'3',stage,begin:'2020-01-01T12:00:00Z',end:'2020-01-01T13:00:00Z',previousCount:0}
];
const edges=rows.map((r,i)=>({id:r.meetingId,stage,previous:i===1?['1']:[]}));

test('a predecessor and its successor are linked, an isolated listing is not',()=>{
  assert.deepEqual([...linkedNodes(rows,edges)].sort(),['1','2']);
});

test('rejects duplicate, missing, late and cross-stage predecessors',()=>{
  for (const previous of [['3'],['9'],['2'],['1','1']]) {
    const changed=[edges[0],{...edges[1],previous},edges[2]];
    assert.throws(()=>linkedNodes(rows,changed));
  }
  assert.throws(()=>linkedNodes(rows,[edges[0],edges[1],edges[1]]));
  assert.throws(()=>linkedNodes(rows,[edges[0],{...edges[1],stage:4888},edges[2]]));
});

test('game windows preserve split IDs and every overlapping candidate, excluding touching boundaries',()=>{
  const iso=s=>new Date(s*1000).toISOString();
  const games=[10,20,30].map((s,i)=>({position:i+1,status:'finished',beginAt:iso(s),endAt:iso(s+5)}));
  const map=(t,series)=>({start_time:t,duration:5,series_id:series});
  const maps=[map(5,'0'),map(10,'a'),map(20,'a'),map(30,'b'),map(31,'c')];
  assert.deepEqual(matchWindows({games:games.toReversed()},maps).map(w=>w.map(m=>m.series_id)),[['a'],['a'],['b','c']]);
});
