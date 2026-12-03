import assert from 'node:assert/strict';
import test from 'node:test';
import {corroborateNativeClock} from './review-dl30-round2-native-clocks.mjs';

const firstAt='2026-12-03T18:00:00.000Z';
const after='2026-12-03T19:00:00.000Z';
const series={match_ids:['12','13'],start_time:Date.parse(firstAt)/1000};
const detail={complete:true,startedAt:firstAt,radiantTeamId:'4',direTeamId:'3'};
const receipt=(mapId,fields={})=>({path:'test.json',digest:'test',
  record:{mapId,detail:{...detail,...fields},fetchedAt:after,source:'openDota'}});

test('requires a complete protocol for the first native map',()=>{
  assert.equal(corroborateNativeClock(['3','4'],series,[receipt('13'),receipt('12',{complete:false})],after).state,
    'first_map_detail_pending');
  const result=corroborateNativeClock(['3','4'],series,[receipt('12')],after);
  assert.equal(result.state,'corroborated');
  assert.equal(result.firstMap,'12');
  assert.equal(result.firstAt,firstAt);
});

test('flags disagreement in starts or team IDs even if another receipt agrees',()=>{
  for(const mismatch of [{startedAt:'2026-12-03T18:00:01.000Z'},{direTeamId:'5'}]) {
    assert.equal(corroborateNativeClock(['3','4'],series,[receipt('12'),receipt('12',mismatch)],after).state,
      'native_clock_conflict');
  }
});
