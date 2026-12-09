import assert from 'node:assert/strict';
import test from 'node:test';
import {countPrior} from '../../tools/research/audit-kuala-lumpur-opening-evidence.mjs';

const opening=Array.from({length:10},(_,i)=>String(100+i));
const owners={...Object.fromEntries(opening.map((a,i)=>[a,String(1+i)])), '111':'11','112':'12'};
const alias={primary:'100',primaryId:'1',additional:'111',additionalId:'11'};
const before=(...accounts)=>({completedAt:9,accounts});

test('counts only groups that fully ended before the target', ()=>{
  const r=countPrior(opening,10,[before(opening),{completedAt:10,accounts:[opening]},
    {completedAt:11,accounts:[opening]}],owners,[],1);
  assert.equal(r.minimumDpcMaps,1);
  assert.equal(r.meetsDpcMinimum,true);
});

test('confirmed alternative account merges maps without double-counting shared slots', ()=>{
  const alternate=['111',...opening.slice(1)];
  const sameMap=[...opening.slice(0,9),'111'];
  const r=countPrior(opening,10,[before(opening,alternate,sameMap)],owners,[alias],2);
  assert.equal(r.members[0].dpcMaps,2);
  assert.equal(r.members[0].ambiguousMaps,1);
  assert.equal(r.members.at(-1).dpcMaps,2);
  assert.equal(r.meetsDpcMinimum,true);
  assert.equal(countPrior(opening,10,[before(opening,alternate)],owners,[],2).members[0].dpcMaps,1);
});

test('a current account conflict or duplicate canonical participant cannot give a complete opening five versus five', ()=>{
  const {100: omitted,...partial}=owners;
  const r=countPrior(opening,10,[before(opening)],partial,[],1);
  assert.equal(r.members[0].dpcMaps,null);
  assert.equal(r.tenVerified,false);
  assert.equal(r.minimumDpcMaps,null);
  const twoAliases=['111',...opening.slice(0,9)];
  assert.equal(countPrior(twoAliases,10,[before(opening)],owners,[alias],1).tenVerified,false);
});

test('rejects conflicting and nested confirmed identity groups', ()=>{
  assert.throws(()=>countPrior(opening,10,[],owners,[alias,alias],5),/inconsistent/);
  const nested={primary:'111',primaryId:'11',additional:'112',additionalId:'12'};
  assert.throws(()=>countPrior(opening,10,[],owners,[alias,nested],5),/nested/);
});
