import test from 'node:test';
import assert from 'node:assert/strict';
import {auditSql,compare} from './account-alias-coverage.mjs';

// Synthetic input with a complete five and a separate list of verified lookup hits.
const card=(id,name,...aliases)=>({id,name,aliases});
function fixture(names=['Alpha','Bravo','Charlie','Delta','Echo']){
  const players=names.map((name,i)=>({name,id:String(i+1),links:0,account:null,overlap:false}));
  const lookup=names.flatMap(name=>[false,true].map(history=>({q:name.toLowerCase(),history,cards:[]})));
  return {scope:{capturedAt:'2026-12-24T01:00:00Z',rows:[{stage:'1',team:'2',teamName:'Example',players}],reserved:[]},
    readOnly:true,ownerCount:1,catalogueOk:true,consistent:true,reviewed:1,lookup};
}

test('isolates alias-only gains and ambiguity, leaving identities and private rows untouched',()=>{
  const input=fixture();
  input.lookup[1].cards=[card('101','Other','Alpha','ALPHA')];
  input.lookup[2].cards=[card('102','Bravo')];
  input.lookup[3].cards=[card('102','Bravo'),card('103','Third','bravo')];
  const before=structuredClone(input),r=compare(input);
  assert.deepEqual(input,before);
  assert.deepEqual(r.primary,{none:4,one:1,multiple:0});
  assert.deepEqual(r.history,{none:3,one:1,multiple:1});
  assert.equal(r.changedSets,2);assert.equal(r.newSingles,1);
  assert.deepEqual(r.historyDetail,{unnamed:0,noCatalogueHit:3,filtered:0,exact:2,variant:0});
  assert.equal(r.automaticLinks,0);assert.equal(r.reviewableSingles,1);
  assert(!JSON.stringify(r).includes('Alpha'));
});
test('exact alias can replace a token match even when the totals do not change',()=>{
  const input=fixture();
  input.lookup[0].cards=[card('101','Team.Alpha')];
  input.lookup[1].cards=[...input.lookup[0].cards,card('102','Different','Alpha')];
  const r=compare(input);
  assert.deepEqual(r.primary,r.history);assert.equal(r.changedSets,1);assert.equal(r.newSingles,0);
});
test('respects trailing dash rules and rejects a numeric or short variant',()=>{
  const input=fixture(['Alpha-','12-','1234-','JT-','Echo']);
  for(const [i,p] of input.scope.rows[0].players.slice(0,4).entries()){
    input.lookup[2*i+1].cards=[card(String(i+101),'Other',p.name.slice(0,-1))];
  }
  assert.equal(compare(input).newSingles,1);
});
test('separates missing names, raw substring hits and allowed variants',()=>{
  const input=fixture();
  input.scope.rows[0].players[0].name=null;
  input.lookup[3].cards=[card('102','Bravotest')];
  input.lookup[5].cards=[card('103','Team.Charlie')];
  assert.deepEqual(compare(input).historyDetail,{unnamed:1,noCatalogueHit:2,filtered:1,exact:0,variant:1});
});
test('slots on repeated stages, reserved IDs and collisions are counted separately',()=>{
  const input=fixture();
  input.scope.reserved=['101'];
  input.lookup[1].cards=[card('101','Alpha')];
  input.lookup[3].cards=input.lookup[5].cards=[card('102','Bravo','Charlie')];
  input.scope.rows.push({...input.scope.rows[0],stage:'2'});
  input.reviewed=2;
  const r=compare(input);
  assert.equal(r.missingSlots,10);assert.equal(r.distinctPlayers,5);
  assert.equal(r.history.one,6);assert.equal(r.reservedSingles,2);assert.equal(r.sharedSingles,4);
  assert.equal(r.reviewableSingles,0);
});
test('excludes linked slots and refuses stale receipts or unverified inputs',()=>{
  const input=fixture();
  Object.assign(input.scope.rows[0].players[0],{links:1,account:'101'});
  assert.equal(compare(input).missingSlots,4);
  for(const change of [{ownerCount:0},{catalogueOk:false},{consistent:false},{readOnly:false},
    {reviewed:0},{lookup:input.lookup.slice(0,-1)}])assert.throws(()=>compare({...input,...change}));
  input.lookup[3].cards=Array(26).fill(card('123','Bravo'));
  assert.throws(()=>compare(input),/truncated/);
});
test('no active account gaps gives an empty report',()=>{
  const input=fixture();
  input.scope.rows=[];input.reviewed=0;input.lookup=[];
  assert.deepEqual(compare(input).history,{none:0,one:0,multiple:0});
});
test('query uses the existing coverage scope in one read-only transaction',async()=>{
  const query=await auditSql();
  assert.match(query,/^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  assert.match(query,/account_link_missing/);
  assert.match(query,/observed_at<=now\(\)/);
  assert.match(query,/ROLLBACK;\s*$/);
});
