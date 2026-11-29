import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkRegisteredFive,checkOpponents,lineupAudit} from '../../tools/research/bo5-lineup-readiness.mjs';

const ids=['1','2','3','4','5'];
const links=ids.map(id=>({providerPlayerId:id,playerId:id,accountId:id,decisionId:'global:'+id}));
const check=(players=ids,rows=links,selection=null)=>checkRegisteredFive('12',players,rows,selection);
test('requires five distinct identities and keeps unknown accounts visible',()=>{
  assert.equal(check().status,'ready');
  assert.equal(check(ids,links.slice(1)).status,'accounts_incomplete');
  assert.equal(check(ids.slice(1)).status,'incomplete_roster');
  assert.equal(check([...ids,'6']).status,'selection_missing');
  assert.equal(check([...ids,'6'],links,ids).status,'ready');
  assert.equal(check([...ids,'6'],links,['1','2','3','4','8']).status,'selection_conflict');
  assert.equal(check(ids,[...links.slice(1),{...links[0],accountId:'2'}]).status,'identity_conflict');
  assert.equal(check(ids,[...links,{...links[0],accountId:'9'}]).status,'identity_conflict');
  assert.equal(checkOpponents([check(),check()]),'opponent_identity_overlap');
});

test('a late finalist pair never reads lineup evidence',async()=>{
  const result=await lineupAudit(null,{status:'late',eligible:false});
  assert.deepEqual(result,{status:'pair_ineligible',pairStatus:'late',teams:[]});
});
