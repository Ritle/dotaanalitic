import test from 'node:test';
import assert from 'node:assert/strict';
import {lineup, historyWitness} from '../../tools/research/review-earlier-bo3-history.mjs';

const players = [0,1,2,3,4,128,129,130,131,132].map((player_slot,i) => ({player_slot,account_id:String(i+100)}));
const target = {account:'101',start:500};
const prior = {account:'101',match_id:'900',leagueid:'3',tier:'professional',start_time:400,end_time:499};
const witness = (row,slots=players) => historyWitness(row,target,new Set(['800']),new Set(['2']),slots);

test('reconstructs both sides by slot, rejects missing, duplicate and anonymous accounts', () => {
  assert.deepEqual(lineup([...players].reverse()),players.map(p => p.account_id));
  assert.equal(lineup(players.slice(1)),null);
  for (const change of [{account_id:null},{account_id:'4294967295'},{account_id:'101'},{player_slot:129}]) {
    assert.equal(lineup([{...players[0],...change},...players.slice(1)]),null);
  }
});

test('earlier history must finish strictly before the target and contain the specific account', () => {
  assert.equal(witness(prior),true);
  for (const change of [{end_time:500},{end_time:501},{start_time:499},{account:'105'},{match_id:'800'},
    {leagueid:'2'},{tier:'amateur'},{tier:null}]) assert.equal(witness({...prior,...change}),false);
  assert.equal(witness(prior,players.filter(p => p.account_id !== target.account)),false);
  assert.equal(witness(prior,players.map(p => ({...p,account_id:'1'+p.account_id}))),false);
});
