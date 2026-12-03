import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {compareNativeLineup,corroborateNativeClock} from './review-dl30-round2-native-clocks.mjs';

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

test('compares Steam32 by native team and reports a replacement without assuming Team A is Radiant',()=>{
  const expected=[
    {name:'Dire',bindingId:'7',nativeTeamId:'3',accounts:['6','7','8','9','11']},
    {name:'Radiant',bindingId:'8',nativeTeamId:'4',accounts:['1','2','3','4','5']}
  ];
  const lineup=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(i+1)]);
  const lineupSha256=createHash('sha256').update(JSON.stringify(lineup)).digest('hex');
  const source={detail:{...detail,lineup,lineupSha256}};
  const actual=compareNativeLineup(expected,[source]);
  assert.equal(actual.status,'lineup_changed');
  assert.deepEqual(actual.teams[0],{name:'Dire',bindingId:'7',matchingAccounts:4,expectedOnly:['11'],actualOnly:['10']});
  assert.equal(actual.teams[1].matchingAccounts,5);
  assert.equal(compareNativeLineup(expected,[]).status,'lineup_projection_pending');
  assert.equal(compareNativeLineup(expected,[source,{detail:{...detail,lineupSha256:'conflict'}}]).status,'lineup_source_conflict');
  assert.throws(()=>compareNativeLineup(expected,[{detail:{...source.detail,lineupSha256:'invalid'}}]));
  const archived=[{detail:{...detail,lineupSha256}}];
  assert.deepEqual(compareNativeLineup(expected,archived),{status:'lineup_changed',verification:'archived_slot_hash'});
  expected[0].accounts=['10','9','8','7','6'];
  assert.deepEqual(compareNativeLineup(expected,archived),{status:'matched',verification:'archived_slot_hash'});
});
