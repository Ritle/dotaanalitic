import test from 'node:test';
import assert from 'node:assert/strict';
import {bindFixture} from '../../tools/research/oga-pit-2021-disclosure.mjs';

const iso=s=>new Date(s*1000).toISOString();
const f={format:3,games:[100,200].map((s,i)=>({position:i+1,beginAt:iso(s),endAt:iso(s+50),nativeId:null}))};
const maps=[100,200].map((start_time,i)=>({start_time,duration:50,series_type:1,match_id:String(i+1),
  radiant_team_id:i?'20':'10',dire_team_id:i?'10':'20'}));

test('whole-series binding tolerates a side swap and an overlapping first game from a different series',()=>{
  const other=[maps[0],{...maps[1],start_time:300}];
  assert.deepEqual(bindFixture(f,new Map([['1',maps],['2',other]])),{seriesId:'1',mapIds:['1','2'],nativeTeams:['10','20']});
});
test('rejects ambiguous intervals, an internal opponent change and an incompatible format',()=>{
  assert.throws(()=>bindFixture(f,new Map([['1',maps],['2',maps]])));
  assert.throws(()=>bindFixture(f,new Map([['1',[maps[0],{...maps[1],dire_team_id:'30'}]]])));
  assert.throws(()=>bindFixture({...f,format:5},new Map([['1',maps]])));
});
