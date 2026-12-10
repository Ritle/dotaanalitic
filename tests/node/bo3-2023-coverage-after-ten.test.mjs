import assert from 'node:assert/strict';
import test from 'node:test';
import {canonicalOwners,summarize} from '../../tools/research/recheck-2023-bo3-coverage-on-pc2.mjs';

const owners={'101':'1','102':'2','103':'3'};
const link={primary:'101',additional:'102',primaryId:'1',additionalId:'2'};

test('before/after comparison removes precisely the chosen Steam32 and its incident alias edge', ()=>{
  const source={owners,aliases:[link]};
  assert.deepEqual(canonicalOwners(source),{'101':'1','102':'1','103':'3'});
  assert.deepEqual(canonicalOwners(source,new Set(['101'])),{'102':'2','103':'3'});
  assert.deepEqual(canonicalOwners(source,new Set(['102'])),{'101':'1','103':'3'});
  assert.deepEqual(source.owners,owners);
});

test('rejects unknown, conflicting or nested confirmed aliases', ()=>{
  assert.throws(()=>canonicalOwners({owners,aliases:[{...link,primaryId:'3'}]}),/unverified/);
  assert.throws(()=>canonicalOwners({owners,aliases:[link,link]}),/conflicting/);
  assert.throws(()=>canonicalOwners({owners,aliases:[link,{primary:'102',additional:'103',primaryId:'2',additionalId:'3'}]}),/nested/);
});

test('rollup does not count a newly verified opening roster as an earlier history pass', ()=>{
  const before={lineups:false,personal:false,strict:false,witnesses:false};
  const after={lineups:true,personal:true,strict:false,witnesses:true};
  const result=summarize([{before,after,newAccounts:['12']},{before,after:{...after,personal:false,witnesses:false},newAccounts:['13']}]);
  assert.equal(result.rows,2);
  assert.equal(result.newlyConfirmedLineups,2);
  assert.deepEqual(result.after,{lineups:2,dpcPersonal:1,dpcStrict:0,earlierWitnesses:1});
});
