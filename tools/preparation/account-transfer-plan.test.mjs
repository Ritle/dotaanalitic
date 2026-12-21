import test from 'node:test';
import assert from 'node:assert/strict';
import {mapProofs} from './account-transfer-plan.mjs';
const slot={accountId:'123'}, source={account_id:'123',player_id:'7'}, target={account_id:'123',player_id:'97'};
const proof={observationId:'proof:1',playerId:'7',provider:'opendota',externalAccountId:'123',status:'verified',
  eventAt:null,knownAt:null,fetchedAt:'2026-12-01T10:00:00.000Z',evidenceRef:'synthetic-fixture',source:'test'};
test('map the numeric identity while preserving unknown historical times and provenance',()=>{
  const {evidence}=mapProofs(slot,source,target,[proof],[]);
  assert.deepEqual(evidence,[{...Object.fromEntries(Object.entries(proof).filter(([key])=>key!=='observationId')),
    sourcePlayerId:'7',sourceObservationId:'proof:1',playerId:'97'}]);
});
test('refuse missing links, disputed identities and legacy-only observations',()=>{
  for (const [from,to,proofs,existing] of [
    [undefined,target,[proof],[]],[source,{...target,account_id:'124'},[proof],[]],
    [source,target,[proof,{...proof,status:'rejected'}],[]],
    [source,target,[{...proof,observationId:'legacy:1'}],[]],
    [source,target,[proof],[{...proof,playerId:'98'}]]
  ]) assert.ok(mapProofs(slot,from,to,proofs,existing).issue);
});

test('keep both observation clocks for distinct proofs of one account',()=>{
  const earlier = {...proof,observationId:'proof:2',eventAt:'2026-11-28T00:00:00.000Z',knownAt:'2026-11-29T00:00:00.000Z'};
  const {evidence} = mapProofs(slot,source,target,[earlier,proof],[{...earlier,playerId:target.player_id}]);
  assert.deepEqual(evidence.map(p=>[p.sourceObservationId,p.eventAt,p.knownAt,p.fetchedAt]),[
    ['proof:2',earlier.eventAt,earlier.knownAt,earlier.fetchedAt],['proof:1',null,null,proof.fetchedAt]
  ]);
});
