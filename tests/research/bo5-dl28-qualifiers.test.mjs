import assert from 'node:assert/strict';
import test from 'node:test';
import {provedEarlier} from '../../tools/research/bo5-dl28-qualifiers.mjs';
import {checkMap} from '../../tools/research/bo5-dl28-coverage.mjs';

test('an unbound registered map must end strictly before the exact native series starts',()=>{
  const members = [{id:'2',start_time:50},{id:'3',start_time:70}];
  const native = {maps:['3','2'],start:50};
  const other = {id:'1',start_time:40,duration:9};
  assert(provedEarlier([other],native,members));
  for (const override of [{duration:10},{duration:null},{id:'3'},{start_time:null}])
    assert.equal(provedEarlier([{...other,...override}],native,members),false);
  assert.equal(provedEarlier([other],native,members.slice(1)),false);
  assert.equal(provedEarlier([other],{...native,start:51},members),false);
  assert.equal(provedEarlier([],native,members),false);
});

test('historical result requires ten numeric accounts, exact sides, pro status and completed evidence',()=>{
  const member = {id:'11',series:'31',league:'19089',radiant:'12',dire:'13',start_time:600,duration:5};
  const players = [0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(20+i)]);
  const row = {...member,players,lobby_type:1,tier:'professional',radiant_win:false};
  const fetchedAt = new Date(610000).toISOString();
  checkMap(row,member,fetchedAt);
  for (const change of [{players:players.slice(1)}, {players:players.toReversed()},
    {players:players.map(([slot])=>[slot,'20'])}, {players:players.map(([s])=>[s,'4294967295'])},
    {lobby_type:0},{tier:null},{radiant:'13'},{series:'32'},{radiant_win:null}])
    assert.throws(()=>checkMap({...row,...change},member,fetchedAt));
  assert.throws(()=>checkMap(row,member,new Date(604000).toISOString()));
});
