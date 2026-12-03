import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {prepareSharedPlayerMap} from '../../packages/ingestion/dist/index.js';
import {verifyExistingOutcome} from '../../tools/research/prepare-dl30-qualifier-history.mjs';

test('a qualifier detail must agree with the previously verified series, outcome and accounts in slot order',()=>{
  const start='2026-10-13T20:00:00.000Z',end='2026-10-13T20:20:00.000Z';
  const slots=[0,1,2,3,4,128,129,130,131,132];
  const detail={match_id:'101',series_id:'102',leagueid:'20359',lobby_type:1,radiant_team_id:'201',dire_team_id:'202',
    start_time:Date.parse(start)/1000,duration:1200,radiant_win:true,
    players:slots.map((player_slot,i)=>({player_slot,account_id:String(i+1),hero_id:i+1})).reverse()};
  const rawBody=JSON.stringify(detail);
  const map=prepareSharedPlayerMap('101',{rawBody,data:detail,source:{provider:'opendota',endpoint:'/matches/101',
    adapterVersion:'opendota-provider-v2',fetchedAt:'2026-12-03T11:00:00.000Z',knownAt:null,
    payloadSha256:createHash('sha256').update(rawBody).digest('hex')}});
  assert(map);
  const observation={startedAt:start,endedAt:end,radiantWon:true,
    radiant:{teamId:'201',accounts:['1','2','3','4','5']},dire:{teamId:'202',accounts:['6','7','8','9','10']}};
  assert.doesNotThrow(()=>verifyExistingOutcome('101','102',observation,map));
  assert.throws(()=>verifyExistingOutcome('101','103',observation,map),/qualifier_identity_changed/);
  assert.throws(()=>verifyExistingOutcome('101','102',{...observation,radiantWon:false},map),/qualifier_result_changed/);
  assert.throws(()=>verifyExistingOutcome('101','102',{...observation,dire:{...observation.dire,accounts:['7','6','8','9','10']}},map),
    /qualifier_accounts_changed/);
});
