import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {coverage,registryHints,sharedHints} from './account-coverage.mjs';
import {organizationIndex,organizationMatch} from './account-coverage-history.mjs';

const roster=(stage='1')=>({stage,team:'10',players:['Alpha','Bravo','Charlie','Delta','Echo'].map((name,i)=>({
  name,id:String(1000+i),links:0,account:null
}))});
const hint=(account,...names)=>({account,names});
const mapCard=(id,nameAtMatch)=>({account:{id,name:'Different'},nameAtMatch,
  matchId:'9001',startedAt:'2026-12-01T10:00:00.000Z',maps:2});
const available=accounts=>({basis:'confirmed',status:'available',accounts});

test('recent maps distinguish additional hints, prior suggestions, ties and reserved IDs',()=>{
  const history=new Map([['1:10',available([mapCard('1','Alpha'),mapCard('2','Bravox'),
    mapCard('3','Charlie'),mapCard('4','Charlie'),mapCard('5','Delta')])]]);
  const lookups=new Map(roster().players.map(p=>[p.id,[]]));
  lookups.set('1001',[{id:'2'}]);
  const report=coverage([roster()],{},['5'],lookups,history);
  assert.deepEqual(report.recentMaps.hints,{exact:1,variant:1,ambiguous:1,collision:1,none:1});
  assert.equal(report.recentMaps.additional,1);
  assert.equal(report.recentMaps.alreadySuggested,1);
  assert.equal(report.automaticLinks,0);
  assert.doesNotMatch(JSON.stringify(report),/Alpha|Bravox|9001/);
});

test('map names are team-scoped and one account cannot identify two entrants',()=>{
  const a=roster(),b=roster('2');
  b.players=b.players.map((p,i)=>({...p,id:String(2000+i)}));
  const lookups=new Map([...a.players,...b.players].map(p=>[p.id,[]]));
  const history=new Map([['1:10',available([mapCard('1','Alpha'),mapCard('2','Echo')])],
    ['2:10',available([mapCard('1','Bravo')])]]);
  const report=coverage([a,b],{local:[hint('2','Delta')]},[],lookups,history);
  assert.equal(report.recentMaps.uniquePlayers,8);
  assert.deepEqual(report.recentMaps.hints,{exact:0,variant:0,ambiguous:0,collision:3,none:5});
  assert.equal(report.recentMaps.additional,0);
  history.delete('2:10');
  assert.throws(()=>coverage([a,b],{},[],lookups,history),/missing_history/);
});

test('duplicate players across stages count once using the strongest available history',()=>{
  const lookups=new Map(roster().players.map(p=>[p.id,[]]));
  const history=new Map([['1:10',{basis:'unresolved',status:'noOrganization',accounts:[],discovery:'tagOnly'}],
    ['2:10',{basis:'name',status:'olderOnly',accounts:[]}]]);
  const recent=coverage([roster(),roster('2')],{},[],lookups,history).recentMaps;
  assert.equal(recent.slots,10);
  assert.equal(recent.uniquePlayers,5);
  assert.equal(recent.playersByHistory.olderOnly,5);
  assert.equal(recent.playersByHistory.noOrganization,0);
  assert.equal(recent.unresolvedByDirectory.tagOnly,1);
});

test('team directory keeps conflicting and rejected identities distinct and checks timestamps',()=>{
  const fetchedAt='2026-12-01T00:00:00.000Z',ts=Date.parse(fetchedAt)/1000;
  const rawBody=JSON.stringify([{team_id:1,name:'First',tag:'One',last_match_time:ts-60},
    {team_id:2,name:'Second',tag:'Two',last_match_time:ts+1},{team_id:3,name:'Third',last_match_time:ts-46*86400}]);
  const source={endpoint:'/teams',fetchedAt,payloadSha256:createHash('sha256').update(rawBody).digest('hex')};
  const shared={teams:[{provider:'opendota',teamId:'2',observations:[{name:'Previous',tag:'Two'}]},
    {provider:'pandascore',teamId:'4',observations:[{name:'First'}]}]};
  const index=organizationIndex({rawBody,source},shared,[{opendota_team_id:'5',name:'Fifth',tag:'Two'}]);
  assert.equal(organizationMatch(index,' Ｆirst ',[]),'oneRecentName');
  assert.equal(organizationMatch(index,'First',['1']),'absent');
  assert.equal(organizationMatch(index,'Previous',[]),'oneOtherName');
  assert.equal(organizationMatch(index,'Third',[]),'oneOtherName');
  assert.equal(organizationMatch(index,'One',[]),'tagOnly');
  assert.equal(organizationMatch(index,'Two',[]),'ambiguous');
  assert.throws(()=>organizationIndex({rawBody:rawBody+' ',source},shared,[]));
});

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
