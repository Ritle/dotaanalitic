import assert from 'node:assert/strict';
import test from 'node:test';
import {recoverClock} from '../../tools/research/bo5-bracket-gaps.mjs';

const row={id:'42',series:'19',start_time:1100,duration:100};
const series={series_id:19,start_time:1000};
const last={match_id:'42',duration:100};
const lower={lastMap:'42'};

test('computes a lower final completion from the clinching map and enforces the strict cutoff',()=>{
  const result=recoverClock(row,series,last,lower,1201);
  assert.equal(result.endedAt,'1970-01-01T00:20:00.000Z');
  assert.equal(result.secondsBeforeFinal,1);
  assert.throws(()=>recoverClock(row,series,last,lower,1200));
});

test('rejects neighboring maps, other series, early starts and conflicting duration',()=>{
  for(const change of [{id:'43'},{series:'18'},{start_time:999},{duration:99}]){
    assert.throws(()=>recoverClock({...row,...change},series,last,lower,1300));
  }
});
