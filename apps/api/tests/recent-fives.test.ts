import {createHash} from 'node:crypto';
import {expect,test} from 'vitest';
import {TournamentReviewListSchema,RecentFiveSchema} from '@dota/contracts';
import {playerIdDirectory,playerIdSource} from '../src/modules/upcoming/liquipedia-player-ids.js';
import {recentGroups,recentHistory,recentFive,parseReviewList,parseLeagueList,fillProfileNames,addSteamAliases,addProNames,addProfessionalAliases} from '../src/modules/upcoming/recent-fives.js';

const now='2026-12-22T11:00:00.000Z',startedAt='2026-12-21T11:00:00.000Z';
const game=(mapId:string,team='200',swap=false)=>({
 mapId,status:'ready',startedAt,
 source:{provider:'valve',scope:'roster_review_only',leagueId:'2',seriesId:'5',fixtureId:'6',fetchedAt:now,payloadSha256:'b'.repeat(64)},
 sides:['radiant','dire'].map((side,i)=>{
  const home=swap?i===0:i===1;
  return {side,externalTeamId:home?team:'100',name:home?'Mock-Team':'Mock Team Academy',
   players:Array.from({length:5},(_,k)=>({accountId:String((home?200:100)+k),heroId:String(1+5*i+k),name:null,persona:null}))};
 })
});
const list=(...maps:unknown[])=>TournamentReviewListSchema.parse({maps,tournamentId:'1',leagueId:'2',leagueName:'Mock',
 grid:{fetchedAt:now,payloadSha256:'a'.repeat(64)},checkedAt:now});
const groups=(...maps:unknown[])=>recentGroups([list(...maps)],' Mock_team ',now);
test('confirmed participants find a repeated side across tags without mixing opponents or accepting duplicate receipts',()=>{
 const first=game('9201'),second=game('9202','201',true);
 const accounts=new Set(['200','201','202']);
 const history=(maps:unknown[],ids=accounts)=>recentHistory(maps.map(m=>list(m)),'New Tag',now,ids);
 expect(recentHistory([list(first,second)],'New Tag',now).groups).toHaveLength(0);
 expect(history([first,second]).groups[0]).toHaveLength(2);
 expect(history([first,first]).groups).toHaveLength(0);
 expect(history([first,second],new Set(['200','201'])).groups).toHaveLength(0);
 expect(history([first,second],new Set(['200','201','100'])).groups).toHaveLength(0);
 expect(history([first,second],new Set(['200','201','202','100','101','102'])).groups).toHaveLength(0);
 expect(recentHistory([list(first,second)],'New Tag',startedAt,accounts).groups).toHaveLength(0);
 expect(history([first,{...second,startedAt:'2026-10-01T00:00:00.000Z'}]).groups).toHaveLength(0);
 expect(history([first,second,game('9201','999')]).groups).toHaveLength(0);
 // A later game for another side prevents using earlier teammate evidence.
 const latest=game('9203');latest.sides[1]!.players[0]!.accountId='998';
 expect(history([first,second,latest]).priorAppearance('200','9202')).toBeUndefined();
});
test('empty search counts distinct usable maps before requiring a repeated lineup',()=>{
 const first=game('9201'),second=game('9202');
 second.sides[1]!.players[0]!.accountId='998';
 const history=recentHistory([list(first,second),list(first)],'Mock Team',now);
 expect(history.eligibleMaps).toBe(2);
 expect(history.groups).toHaveLength(0);
 expect(recentHistory([list(first),list(first)],'Mock Team',now).eligibleMaps).toBe(1);
 expect(recentHistory([list(first),list(game('9201','999'))],'Mock Team',now).eligibleMaps).toBe(0);
 expect(recentHistory([list(first)],'Other',now).eligibleMaps).toBe(0);
});
test('reviewed professional aliases require the exact registration, unique directory ID and dated team evidence',()=>{
 const previous={...game('9301'),startedAt:'2026-12-19T10:00:00.000Z'};
 const history=recentHistory([list(previous,game('9302'))],'Mock-Team',now);
 const five=recentFive(history.groups[0]!,now,new Map(),[]);
 const member={providerPlayerId:'400',name:'Mock'};
 const alias={...member,professionalName:'Other',accountId:'200',source:'https://cyberscore.live/en/players/mock/',checkedAt:now};
 const directory=(...ids:string[])=>playerIdDirectory({source:playerIdSource,license:'CC-BY-SA-3.0',checkedAt:now,
  players:ids.map(accountId=>({name:'Other',accountId}))},now);
 const run=(members=[member],linked:string[]=[],ids=['200'],proof=history.priorAppearance)=>
  addProfessionalAliases([five],members,new Set(linked),proof,directory(...ids),[alias])[0]!;
 const result=run();
 expect(result.labels).toMatchObject([{source:'professional_alias',name:'Mock',accountId:'200',
  priorAppearance:{mapId:'9301'},aliasProof:{professionalName:'Other',providerPlayerId:'400'}}]);
 expect(five.labels).toEqual([]);
 for(const change of [{aliasProof:undefined},{priorAppearance:undefined},{source:'local'},
  {aliasProof:{...result.labels[0]!.aliasProof,source:'https://invalid/'}}])
  expect(RecentFiveSchema.safeParse({...result,labels:[{...result.labels[0],...change}]}).success).toBe(false);
 const other={...member,providerPlayerId:'401'};
 for(const rejected of [run([other]),run([member,other]),run([{...member,name:'Different'}]),run([member],['200']),
  run([member],[],['201']),run([member],[],['200','201']),run([member],[],['200'],()=>undefined)])
  expect(rejected).toEqual(five);
});
test('a reviewed Valve alias needs the same team, dated maps and a unique spelling on the side',()=>{
 const previous={...game('9303'),startedAt:'2026-12-19T10:00:00.000Z'};
 const history=recentHistory([list(previous,game('9304'))],'Mock-Team',now);
 const member={providerPlayerId:'400',name:'Mock'};
 const alias={...member,professionalName:'Other-',accountId:'200',source:'https://cyberscore.live/en/players/mock/',checkedAt:now};
 const run=(ids:string[],valveTeamId='200',directoryName='Unrelated')=>{
  const directory=playerIdDirectory({source:playerIdSource,license:'CC-BY-SA-3.0',checkedAt:now,
   players:[{name:directoryName,accountId:'201'}]},now);
  const five=recentFive(history.groups[0]!,now,new Map(),ids.map(accountId=>({
   accountId,name:'other-',source:'local',observedAt:now
  })));
  return addProfessionalAliases([five],[member],new Set(),history.priorAppearance,directory,[{...alias,valveTeamId}])[0]!;
 };
 const result=run(['200']),label=result.labels[1]!;
 expect(label.aliasProof).toMatchObject({valveTeamId:'200',professionalName:'Other-'});
 expect(label.aliasProof?.directorySha256).toBeUndefined();
 for(const change of [{valveTeamId:'201'},{valveTeamId:undefined},{directorySha256:'c'.repeat(64)}]){
  expect(RecentFiveSchema.safeParse({...result,labels:[{...label,aliasProof:{...label.aliasProof,...change}}]}).success).toBe(false);
 }
 for(const rejected of [run([]),run(['201']),run(['200','201']),run(['200'],'210'),run(['200'],'200','Other-')])
  expect(rejected.labels.some(l=>l.source==='professional_alias')).toBe(false);
});
test('a dated appearance follows the account across five changes, never another team ID or a duplicate',()=>{
 const first={...game('9101','200',true),startedAt:'2026-12-18T10:00:00.000Z'};
 first.sides[0]!.players[4]!.accountId='888';
 const current=game('9103'),sameDay={...game('9102'),startedAt:'2026-12-21T09:00:00.000Z'};
 const history=recentHistory([list(first),list(first,current,sameDay)],'Mock Team',now);
 const prior=history.priorAppearance('200','9103');
 expect(prior).toEqual({teamId:'200',mapId:'9101',startedAt:first.startedAt,observedAt:now});
 expect(history.priorAppearance('204','9103')).toBeUndefined();
 expect(history.priorAppearance('200','9102')).toBeUndefined();
 expect(history.groups[0]).toHaveLength(2);
 const five=recentFive(history.groups[0]!,now,new Map(),[]);
 const check=(priorAppearance:unknown)=>RecentFiveSchema.safeParse({...five,labels:[{
  source:'stratz',name:'Mock',accountId:'200',profileTeamId:'301',observedAt:now,priorAppearance
 }]}).success;
 expect(check(prior)).toBe(true);
 for(const change of [{teamId:'999'},{startedAt:sameDay.startedAt},{mapId:'9103'},{observedAt:'2027-01-01T00:00:00.000Z'}])
  expect(check({...prior,...change})).toBe(false);
 const conflict={...game('9101','999',true),startedAt:first.startedAt};
 expect(recentHistory([list(first),list(conflict,current)],'Mock Team',now).priorAppearance('200','9103')).toBeUndefined();
 expect(recentHistory([list(conflict,current)],'Mock Team',now).priorAppearance('200','9103')).toBeUndefined();
});
test('an intervening or newer appearance elsewhere blocks the suggestion even for a single map',()=>{
 const prior={...game('9201'),startedAt:'2026-12-18T10:00:00.000Z'};
 const other=game('9202','300');
 other.sides[1]!.name='Another';
 const check=(date:string)=>recentHistory([list(prior,{...other,startedAt:date},game('9203'))],'Mock-Team',now)
  .priorAppearance('200','9203');
 expect(check('2026-12-17T10:00:00.000Z')).toBeDefined();
 expect(check('2026-12-20T10:00:00.000Z')).toBeUndefined();
 expect(check('2026-12-22T10:00:00.000Z')).toBeUndefined();
});
test('STRATZ only checks unresolved side accounts once, rejects mismatches and preserves Steam hints on failure',async()=>{
 const five=recentFive(groups(game('9001'),game('9002'))[0]!,now,new Map(),[
  {source:'steam_alias',name:'Known',accountId:'200',observedAt:now}
 ]);
 const roster=['Known','Mock'],linked=new Set(['201']);
 const profile=(id:string)=>({provider:'stratz' as const,sourceKey:'stratz:player:'+id,fetchedAt:now,
  payloadSha256:'c'.repeat(64),knownAt:null,eventAt:null,
  players:[{accountId:id,providerPlayerId:id,providerTeamId:'321',name:'Mock_',roles:[]}]});
 let calls=0;
 const results=await addProNames([five,five],roster,linked,async ids=>{
  calls++;expect(ids).toEqual(['202','203','204']);
  return [profile('100'),profile('201'),profile('202'),{...profile('203'),sourceKey:'stratz:player:202'},
   {...profile('204'),fetchedAt:'2099-01-01T00:00:00.000Z'}];
 });
 expect(calls).toBe(1);
 for(const result of results)expect(result.labels).toEqual([...five.labels,
  {accountId:'202',source:'stratz',profileTeamId:'321',name:'Mock_',observedAt:now}]);
 expect(await addProNames([five],roster,linked,async()=>{throw Error('offline');})).toEqual([five]);
});
test('Steam names only supplement unresolved accounts on the selected side and must match a roster nickname',async()=>{
 const group=groups(game('9001'),game('9002'))[0]!;
 const five=recentFive(group,now,new Map(),[
  {source:'local',name:'Known',accountId:'200',observedAt:now},
  {source:'profile',name:'Other',accountId:'202',observedAt:now}
 ]);
 const fetchedAt=new Date().toISOString();
 const results=await addSteamAliases([five,five],['known','Ｒoster',null],new Set(['201']),{
  async lookup(ids){
   expect(ids).toEqual(['202','203','204']);
   return ['100','200','201','202','203'].map(accountId=>({accountId,
    names:['Unrelated','Roster','ROSTER','Roster Jr'],fetchedAt:accountId==='203'?'2099-01-01T00:00:00.000Z':fetchedAt}));
  }
 });
 for(const result of results){
  expect(result.labels).toEqual([...five.labels,{accountId:'202',name:'Roster',observedAt:fetchedAt,source:'steam_alias'}]);
  expect(result.map).toEqual(five.map);
 }
 expect(five.labels).toHaveLength(2);
});
test('Steam failure keeps other evidence and an already matched five does not trigger a lookup',async()=>{
 const group=groups(game('9001'),game('9002'))[0]!;
 const five=recentFive(group,now,new Map(),[]);
 const reads:string[][]=[];
 const client={async lookup(ids:string[]):Promise<never>{reads.push(ids);throw Error('offline');}};
 expect(await addSteamAliases([five],['Player'],new Set(['200','201','202','203','204']),client)).toEqual([five]);
 expect(await addSteamAliases([five],[null,' '],new Set(),client)).toEqual([five]);
 expect(reads).toEqual([]);
 expect(await addSteamAliases([five],['Player'],new Set(),client)).toEqual([five]);
 expect(reads).toHaveLength(1);
});
function profile(id:string,steam=id,fetchedAt=new Date().toISOString()){
 const rawBody=JSON.stringify({profile:{account_id:Number(id),name:'Alias '+id,steamid:String(76561197960265728n+BigInt(steam))}});
 return {rawBody,source:{endpoint:'/players/'+id,fetchedAt,payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
}
test('only fetches one unnamed, unlocked ID on the selected side and reuses it across groups',async()=>{
 const group=groups(game('9001'),game('9002'))[0]!;
 const five=recentFive(group,now,new Map(),[{name:'Known',accountId:'200',source:'local',observedAt:now}]);
 const reads:string[]=[],cached=new Map([['201',profile('201')],['101',profile('101')]]);
 const results=await fillProfileNames([five,five],cached,new Set(['202']),async id=>{reads.push(id);return profile(id);});
 expect(reads).toEqual(['203']);
 for(const result of results){
  expect(result.labels.map(l=>[l.accountId,l.name,l.source])).toEqual([
   ['200','Known','local'],['201','Alias 201','profile'],['203','Alias 203','profile']]);
  expect(result.map).toEqual(five.map);
 }
 expect(five.labels).toHaveLength(1);
});
test('a complete cache requires no requests and cached profiles work without a provider',async()=>{
 const five=recentFive(groups(game('9001'),game('9002'))[0]!,now,new Map(),[]);
 const cache=new Map(['200','201','202','203','204'].map(id=>[id,profile(id)]));
 const reads:string[]=[];
 const result=await fillProfileNames([five],cache,new Set(),async id=>{reads.push(id);return profile(id);});
 expect(result[0]!.labels).toHaveLength(5);
 expect(reads).toEqual([]);
 expect((await fillProfileNames([five],cache,new Set()))[0]!.labels).toEqual(result[0]!.labels);
});
test('profile outages, altered bytes, wrong account or future observations keep the five untouched',async()=>{
 const five=recentFive(groups(game('9001'),game('9002'))[0]!,now,new Map(),[]);
 const other=profile('201');
 for(const bad of [other,{...other,source:{...other.source,endpoint:'/players/200'}},profile('200','201'),
   {...profile('200'),rawBody:'{}'},profile('200','200','2099-01-01T00:00:00.000Z'),null]){
  const reads:string[]=[];
  const result=await fillProfileNames([five],new Map(),new Set(),async id=>{
   reads.push(id);if(!bad)throw Error('provider unavailable');return bad;
  });
  expect(reads).toEqual(['200']);
  expect(result).toEqual([five]);
 }
});
test('a league-only map can inform recent fives but never passes as a stage fixture',()=>{
 const data={leagueId:'2',leagueName:'Other event',checkedAt:now,startsAt:startedAt,endsAt:now,
  grid:{fetchedAt:now,payloadSha256:'c'.repeat(64)},maps:[game('9001'),game('9002','201')].map(m=>{
   const {fixtureId,...source}=m.source;
   return {...m,source:{...source,scope:'league_roster_only'}};
  })};
 const row=(body=JSON.stringify(data))=>({body,digest:createHash('sha256').update(body).digest('hex'),
  checked:new Date(now),league_id:'2'});
 const league=parseLeagueList(row());
 expect(()=>parseReviewList(row(),'99')).toThrow();
 expect(()=>parseLeagueList({...row(),league_id:'3'})).toThrow('invalid_binding');
 expect(()=>parseLeagueList({...row(),digest:'x'})).toThrow('invalid_cache');
 expect(()=>parseLeagueList(row(JSON.stringify({...data,endsAt:startedAt})))).toThrow();
 const [group]=recentGroups([league,list(game('9001'))],'Mock Team',now);
 const five=recentFive(group!,now,new Map(),[]);
 expect(five).toMatchObject({count:2,map:{source:{scope:'league_roster_only'}}});
 expect(five.map.source).not.toHaveProperty('fixtureId');
});
test('same Steam five survives team ID and side changes, repeated stages do not inflate counts',()=>{
 const first=game('9001'),last=game('9002','201',true);
 last.sides[0]!.players.reverse();
 const rows=recentGroups([list(first),list(last),list(first)],'mock team',now);
 expect(rows).toHaveLength(1);
 const result=recentFive(rows[0]!,now,new Map(),[]);
 expect(result).toMatchObject({count:2,teamIds:['201','200'],leagueIds:['2'],side:'radiant',map:{mapId:'9002'}});
 expect(RecentFiveSchema.safeParse({...result,labels:[{name:'Alias',accountId:'100',observedAt:now,source:'local'}]}).success).toBe(false);
 expect(recentGroups([list(first),list(first)],'mock team',now)).toHaveLength(0);
});
test('rejects substitutions, same-name opponents, conflicting receipts, stale and future maps',()=>{
 const first=game('9001'),next=game('9002');
 next.sides[1]!.players[0]!.accountId='700';
 expect(groups(first,next)).toHaveLength(0);
 expect(groups(first,next,game('9003'),{...next,mapId:'9004'})).toHaveLength(2);
 next.sides[0]!.name='Mock Team';
 expect(groups(first,next,{...next,mapId:'9003'})).toHaveLength(0);
 expect(recentGroups([list(first,game('9002')),list(game('9001','900'))],'mock team',now)).toHaveLength(0);
 for(const time of ['2026-11-01T12:00:00.000Z','2027-01-21T11:00:00.000Z'])
  expect(recentGroups([list(first,game('9002'))],'mock team',time)).toHaveLength(0);
});
function detail(team=200,account=200,start=startedAt){
 const rawBody=JSON.stringify({match_id:9001,start_time:Date.parse(start)/1000,duration:1500,radiant_win:true,
  radiant_team_id:100,dire_team_id:team,players:Array.from({length:5},(_,i)=>({
   player_slot:128+i,account_id:i===0?account:200+i,personaname:i===0?'Alias':null})).reverse()});
 return {rawBody,source:{endpoint:'/matches/9001',fetchedAt:now,payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
}
test('only a bound detailed map can add its spellings, Valve records stay unchanged',()=>{
 const group=groups(game('9001'),game('9002'))[0]!;
 const read=(receipt:unknown)=>recentFive(group,now,new Map([['9001',receipt]]),[]);
 const result=read(detail());
 expect(result.labels).toEqual([{name:'Alias',source:'detail',accountId:'200',mapId:'9001',observedAt:now}]);
 expect(result.map.sides[1]?.players?.[0]?.persona).toBeNull();
 for(const wrong of [detail(201),detail(200,800),detail(200,200,'2026-12-21T12:00:00.000Z'),{...detail(),rawBody:'{}'}])
  expect(read(wrong).labels).toEqual([]);
});
test('receipts remain bound to their digest, stage, clock and league',()=>{
 const data=list(game('9001')),body=JSON.stringify(data);
 const row={body,digest:createHash('sha256').update(body).digest('hex'),checked:new Date(now),league_id:'2'};
 expect(parseReviewList(row,'1')).toEqual(data);
 expect(()=>parseReviewList(row,'3')).toThrow('invalid_binding');
 for(const change of [{digest:'bad'},{checked:new Date(startedAt)},{league_id:'3'}])
  expect(()=>parseReviewList({...row,...change},'1')).toThrow();
});
