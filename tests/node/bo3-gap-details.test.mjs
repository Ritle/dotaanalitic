import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDetail, selectDetails } from '../../tools/research/bo3-gap-details.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(i+100)]);
const meta={match_id:'200',leagueid:'7',series_id:'81',tier:'professional',lobby_type:1,start_time:1000,duration:300,slots};
const players=slots.map(([player_slot,account_id])=>({player_slot,account_id}));
const match={...meta,players,series_type:1,radiant_win:false,radiant_team_id:'9',dire_team_id:'10'};
const result={...match,tier:'professional'};
const fetchedAt=new Date(2000000).toISOString();

test('deduplicates most recent maps but retains individual cutoffs and tied players',()=>{
  const gap={account:'101',series:'99',edition:'3',after:1100,before:1301,byReason:{absent_from_frozen_inventory:['201','200']}};
  const maps=new Map([['200',meta],['201',{...meta,match_id:'201'}]]);
  assert.deepEqual([...selectDetails([gap,{...gap,account:'100'}],maps).keys()],['201']);
  assert.equal(selectDetails([gap,{...gap,account:'100'}],maps).get('201').length,2);
  for(const changed of [{before:1300},{after:1300},{account:'999'},{series:'81'}])
    assert.throws(()=>selectDetails([{...gap,...changed}],maps));
});

test('cross-checks actual slots, native teams, numeric series, boolean outcome and completion clock',()=>{
  assert.deepEqual(checkDetail({...match,players:players.toReversed()},meta,result,fetchedAt),[]);
  const swapped=players.map(p=>({...p}));
  [swapped[0].account_id,swapped[5].account_id]=[swapped[5].account_id,swapped[0].account_id];
  assert(checkDetail({...match,players:swapped},meta,result,fetchedAt).includes('LINEUP_DISAGREEMENT'));
  assert(checkDetail(match,meta,{...result,radiant_win:true},fetchedAt).includes('EXPLORER_DISAGREEMENT'));
  assert(checkDetail(match,meta,undefined,fetchedAt).includes('EXPLORER_DISAGREEMENT'));
  assert(checkDetail({...match,radiant_win:null},meta,result,fetchedAt).includes('OUTCOME_UNKNOWN'));
  assert(checkDetail({...match,series_id:null},meta,result,fetchedAt).includes('SERIES_ID'));
  assert(checkDetail({...match,dire_team_id:'9'},meta,result,fetchedAt).includes('TEAM_IDENTITIES'));
  assert(checkDetail(match,{...meta,tier:'amateur'},result,fetchedAt).includes('PRO_MAP_CONTEXT'));
  assert(checkDetail(match,meta,result,new Date(1299000).toISOString()).includes('MAP_CLOCK'));
});
