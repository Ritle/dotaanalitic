import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {coverage,registryHints,sharedHints} from './account-coverage.mjs';

const roster=(stage='1')=>({stage,team:'10',players:['Alpha','Bravo','Charlie','Delta','Echo'].map((name,i)=>({
  name,id:String(1000+i),links:0,account:null
}))});
const hint=(account,...names)=>({account,names});

test('same players in two stages count once, complete hints never confirm a five',()=>{
  const a=roster(),b=roster('2');
  const local=[hint('1',' ＡLPHA '),hint('2','bravo','Bravo'),hint('3','Charlie')];
  const shared=[hint('1','Alpha'),hint('4','Delta'),hint('5','Echo')];
  const result=coverage([a,b],{local,shared});
  assert.deepEqual(result,{
    teams:2,missingSlots:10,uniqueMissing:5,bySource:{local:{matched:3,single:3},shared:{matched:3,single:3}},
    single:5,ambiguous:0,collision:0,none:0,singleSlots:10,allSuggested:2,
    policy:'exact_names_review_only',automaticLinks:0
  });
  assert.doesNotMatch(JSON.stringify(result),/alpha|1000/i);
});

test('cross-source ambiguity, reused accounts and already linked players block suggestions',()=>{
  const a=roster();
  Object.assign(a.players[4],{links:1,account:'4'});
  const local=[hint('1','Alpha'),hint('2','Bravo','Charlie'),hint('4','Delta')];
  const r=coverage([a],{local,shared:[hint('3','alpha')]});
  assert.equal(r.uniqueMissing,4);
  assert.equal(r.ambiguous,1);
  assert.equal(r.collision,3);
  assert.equal(r.allSuggested,0);
  assert.equal(r.single,0);
});

test('no partial matches or numeric inference, different aliases across stages need review',()=>{
  const a=roster(),b=roster('2');
  a.players[0].name='999';b.players[0].name=null;
  b.players[1].name='B';
  const hints=[hint('999','Other'),hint('2','Bravo','B'),hint('3','Ch'),hint('4','Delta')];
  const r=coverage([a,b],{local:hints},['4']);
  assert.equal(r.ambiguous,1);
  assert.equal(r.collision,1);
  assert.equal(r.none,3);
  assert.equal(r.single,0);
});

test('a local hit can hide other exact matches, and the catalogue search may miss a persona',()=>{
  const local=[hint('1','Alpha'),hint('2','Bravo'),hint('3','Charlie')];
  const openDota=[hint('4','Alpha'),hint('5','Bravo'),hint('6','Bravo'),hint('7','Delta')];
  const lookups=new Map([['1000',[{id:'1'}]],['1001',[{id:'2'},{id:'5'}]],['1002',[{id:'3'}]],['1003',[]],['1004',[{id:'9'}]]]);
  const rows=[roster(),roster('2')];
  const result=coverage(rows,{local,openDota},[],lookups);
  assert.deepEqual(result.search,{checked:5,singleFound:1,singleMissed:1,hiddenAlternatives:1,
    partialAlternatives:1,otherMatches:1,exactPrefill:1,exactNeedsProfile:0});
  lookups.set('1003',[{id:'7',discovery:true}]);
  const profile=coverage(rows,{local,openDota},[],lookups).search;
  assert.equal(profile.exactPrefill,1);
  assert.equal(profile.exactNeedsProfile,1);
  assert.equal(result.automaticLinks,0);
  lookups.delete('1000');
  assert.throws(()=>coverage(rows,{local,openDota},[],lookups),/missing_lookup/);
});

test('known slots count toward complete suggestions but unresolved links do not',()=>{
  const a=roster();
  Object.assign(a.players[0],{links:1,account:'1'});
  const local=a.players.slice(1).map((p,i)=>hint(String(i+2),p.name));
  const result=coverage([a],{local});
  assert.equal(result.allSuggested,1);
  assert.equal(result.missingSlots,4);
  Object.assign(a.players[0],{links:2,account:null});
  assert.equal(coverage([a],{local}).allSuggested,0);
});

test('invalid input or inconsistent links fail rather than inflate coverage',()=>{
  const a=roster(),b=roster('2');
  assert.throws(()=>coverage([a,a],{}),/invalid_five/);
  Object.assign(b.players[0],{links:1,account:'5'});
  assert.throws(()=>coverage([a,b],{}),/inconsistent_link/);
  b.players[0].links=2;
  assert.throws(()=>coverage([b],{}),/invalid_link/);
  a.players[0].id=a.players[1].id;
  assert.throws(()=>coverage([a],{}),/invalid_five/);
  assert.throws(()=>coverage([roster()],{local:[hint('4294967296','Alpha')]}));
});

test('Steam pair, endpoint, digest and TTL are verified before using persona names',()=>{
  const fetchedAt='2026-12-01T10:00:00.000Z';
  const rawBody=JSON.stringify([
    {account_id:1,steamid:'76561197960265729',team_id:null,name:'A',personaname:'Alpha'},
    {account_id:2,steamid:'76561197960265729',team_id:null,name:'B'},
    {account_id:3,team_id:null,name:'C'}
  ]);
  const source={endpoint:'/proPlayers',fetchedAt,payloadSha256:createHash('sha256').update(rawBody).digest('hex')};
  assert.deepEqual(registryHints({source,rawBody},fetchedAt),[hint('1','A','Alpha')]);
  for(const time of ['2026-12-01T11:00:00.000Z','2026-12-01T09:59:59.999Z'])
    assert.throws(()=>registryHints({source,rawBody},time),/invalid_registry/);
  assert.throws(()=>registryHints({source,rawBody:rawBody+' '},fetchedAt),/invalid_registry/);
  assert.throws(()=>registryHints({source:{...source,endpoint:'/search'},rawBody},fetchedAt),/invalid_registry/);
});

test('only verified names from shared profiles without conflicts contribute',()=>{
  const verified={identityStatus:'verified',nickname:'A',aliases:['Alpha']};
  const unknown={identityStatus:'unknown',nickname:'B',aliases:[]};
  const players=[{accountId:'1',observations:[verified,unknown]},
    {accountId:'2',observations:[verified,{identityStatus:'conflict'}]},
    {accountId:'3',observations:[unknown]}];
  assert.deepEqual(sharedHints({players}),[hint('1','A','Alpha')]);
});
