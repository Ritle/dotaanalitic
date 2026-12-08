import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyMapSlots} from '../../tools/research/reconcile-dreamleague24.mjs';

const stamp=seconds=>new Date(seconds*1000).toISOString();
const game=(position,begin,end)=>({position,status:'finished',forfeit:false,nativeId:null,beginAt:stamp(begin),endAt:stamp(end)});
const fixture={id:101,format:3,status:'finished',forfeit:false,games:[game(1,110,180),game(2,220,280)]};
const maps=[{match_id:401,series_type:3,start_time:100,duration:55},{match_id:402,series_type:1,start_time:212,duration:50}];

test('matches played slots when clocks overlap and preserves native type codes',()=>{
  const original=structuredClone(maps);
  verifyMapSlots(fixture,[fixture],maps);
  assert.deepEqual(maps,original);
});
test('refuses a concurrent meeting and a boundary-only time match',()=>{
  const other={...fixture,id:102};
  assert.throws(()=>verifyMapSlots(fixture,[fixture,other],maps),/Ambiguous time/);
  assert.throws(()=>verifyMapSlots(fixture,[fixture],[{...maps[0],start_time:55},maps[1]]),/Ambiguous time/);
});
test('rejects repeated map IDs, a conflicting published ID and a technical game',()=>{
  assert.throws(()=>verifyMapSlots(fixture,[fixture],[maps[0],{...maps[1],match_id:401}]));
  for(const change of [{nativeId:499},{forfeit:true}]) {
    const altered={...fixture,games:[{...fixture.games[0],...change},fixture.games[1]]};
    assert.throws(()=>verifyMapSlots(altered,[altered],maps));
  }
});
