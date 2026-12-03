import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveAgrees,receiptMap} from '../../tools/research/backfill-shared-player-history.mjs';
import {replaySharedPlayerMap} from '../../packages/ingestion/dist/index.js';

const players=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>({player_slot:slot,hero_id:i+1,account_id:i+100}));
const payload={players,match_id:1,leagueid:2,lobby_type:1,start_time:100,duration:20,radiant_win:true};
const row={id:'1',payload,original:'a'.repeat(64),fetched:new Date(130000),started:new Date(100000),
  duration:20,winner:true,league:'2',slots:players.map(p=>[p.player_slot,String(p.account_id),p.hero_id])};

test('a stored JSONB projection preserves the original digest and observation clock',()=>{
  const record=receiptMap(row),observation=replaySharedPlayerMap(record,'1');
  assert.equal(record.originalSha256,row.original);
  assert.notEqual(observation.source.payloadSha256,row.original);
  assert.equal(observation.source.fetchedAt,row.fetched.toISOString());
  assert.equal(observation.source.knownAt,null);
  assert.throws(()=>receiptMap({...row,winner:false}));
  assert.throws(()=>receiptMap({...row,slots:row.slots.slice(1)}));
  assert.throws(()=>receiptMap({...row,payload:{...payload,chat:['private']}}));
});

test('a later archive may supply a missing lane but cannot revise a known fact',()=>{
  const missing={players:[{player_slot:128,account_id:'2'},{player_slot:0,account_id:'1',lane_role:null}]};
  const full={players:[{player_slot:0,account_id:'1',lane_role:3},{player_slot:128,account_id:'2',lane_role:2}]};
  assert(archiveAgrees(missing,full));
  assert(!archiveAgrees(full,missing));
  assert(!archiveAgrees(full,{players:full.players.map(p=>({...p,lane_role:1}))}));
  assert(!archiveAgrees(missing,{players:full.players.map(p=>({...p,account_id:'9'}))}));
});
