import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {beforeAll,afterAll,test,expect,vi} from 'vitest';
import * as reviewedStages from '../src/modules/upcoming/reviewed-stage-organizations';
import {RosterCatalogueBindingSchema} from '@dota/contracts';
import type {FastifyInstance} from 'fastify';
import {PlayerCatalogueRepository,sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../tests/helpers/upcoming';
import {syntheticCatalogue} from '../../../tests/helpers/roster-catalogue';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,cookie:string,csrf:string,rosterSha:string;
const fixture=syntheticCatalogue(),route='/api/v1/upcoming/70001/catalogue';
const mapCalls:string[]=[];
const headers=()=>({cookie,origin:'http://localhost:5173','x-csrf-token':csrf});
const post=(suffix:string,payload:unknown)=>app.inject({method:'POST',url:route+'/'+suffix,headers:headers(),payload});
const input=()=>({requestId:randomUUID(),providerTeamId:'74001',teamId:'71',expectedRevision:0,rosterSha256:rosterSha,
 registrySha256:fixture.registry.source.payloadSha256,players:Array.from({length:5},(_,i)=>({providerPlayerId:String(75001+i),accountId:String(1001+i)})),confirmedByOwner:true});
beforeAll(async()=>{
 database=await testDatabase();const password=randomBytes(24).toString('base64url');await new AuthService(database.db).provision('synthetic-bridge',password);
 app=await buildApp(readConfig({DATABASE_URL:database.url,PANDASCORE_API_TOKEN:scheduleToken}),{db:database.db,logger:false,catalogueProvider:async (key,query)=>{
  if(key==='team:705'){
   const rawBody=JSON.stringify({team_id:705,name:'Synthetic Dire'});
   return {rawBody,source:{endpoint:'/teams/705',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
  }
  if(!key.startsWith('map:'))return fixture.provider(key,query);
  const id=Number(key.slice(4)),fetchedAt=new Date().toISOString();
  mapCalls.push(key);
  const rawBody=JSON.stringify({match_id:id===920003?920004:id,start_time:Math.floor(Date.now()/1000)-3600,
   players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:i+123,account_id:500+i,name:'Synthetic '+i,hero_id:i+1})).reverse(),
   duration:900,radiant_win:id===920002?null:false,radiant_team_id:71,dire_team_id:id===920005?null:705,
   radiant_team:{team_id:71,name:'Synthetic Radiant'},dire_team:id===920005?null:{team_id:705,name:'Synthetic Dire'}});
  return {rawBody,source:{endpoint:'/matches/'+id,fetchedAt,payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
 },
  pandascoreFetch:async url=>{
   if(!url.pathname.endsWith('/rosters')){
    const [match]=syntheticSchedule();return Response.json([match,{...match,id:70002,tournament:{id:71002,name:'Later event'}}]);
   }
   const r=syntheticRosters();r.rosters.forEach((t,i)=>t.players.forEach((p,j)=>{p.name=fixture.players[i*6+j]!.name;}));
   if(url.pathname.includes('/71002/'))r.rosters=[{...r.rosters[1]!,id:74114,name:'New event name'}];
   return Response.json(r);
  }});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-bridge',password}});
 const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');csrf=login.json().csrfToken;
 for(const url of ['/api/v1/upcoming/refresh','/api/v1/upcoming/tournaments/71001/refresh'])expect((await app.inject({method:'POST',url,headers:headers(),payload:{}})).statusCode).toBe(200);
 rosterSha=(await app.inject({url:route,headers:{cookie}})).json().rosterSha256;
},30000);
afterAll(async()=>{await app?.close();await database?.close();},30000);
test('Steam refresh is scoped, CSRF protected and never falls back to provider requests',async()=>{
 const url='/api/v1/upcoming/tournaments/71001/teams/74001/catalogue/steam-progress';
 const call=(payload:unknown,token=csrf)=>app.inject({method:'POST',url,headers:{...headers(),'x-csrf-token':token},payload});
 const payload={rosterSha256:rosterSha,accounts:['1001']};
 const initial=mapCalls.length;
 expect((await call(payload,'')).statusCode).toBe(403);
 expect((await call({...payload,accounts:['1001','1001']})).statusCode).toBe(400);
 expect((await call({...payload,names:['arbitrary']})).statusCode).toBe(400);
 expect((await call({...payload,rosterSha256:'0'.repeat(64)})).statusCode).toBe(409);
 // Test database has no shared authority. An outage must leave the draft alone.
 expect((await call(payload)).statusCode).toBe(503);
 expect(mapCalls).toHaveLength(initial);
});
test('only a pinned historical roster can apply an archived proof and an existing owner decision survives',async()=>{
 const stage='21967',team='136650',proof=reviewedStages.reviewedStageOrganization(stage,team)!;
 const body={externalTeamId:proof.externalTeamId,evidenceSha256:proof.evidenceSha256,requestId:randomUUID(),confirmedByOwner:true};
 const url=(id:string)=>'/api/v1/upcoming/tournaments/'+id+'/teams/'+team+'/catalogue/apply-archived-organization';
 const apply=(payload:unknown,id=stage)=>app.inject({method:'POST',url:url(id),headers:headers(),payload});
 for(const [payload,id,code] of [
  [{...body,evidenceSha256:'0'.repeat(64)},stage,409],[{...body,externalTeamId:'1'},stage,409],
  [body,'22010',409],[{...body,rosterSha256:'a'.repeat(64)},stage,400]
 ] as const)expect((await apply(payload,id)).statusCode).toBe(code);
 const saved=await apply(body);expect(saved.statusCode,saved.body).toBe(200);
 try{
  expect(saved.json()).toMatchObject({evidenceSha256:proof.evidenceSha256,matchIds:proof.matchIds,decision:{decisionId:body.requestId}});
  expect((await apply(body)).json()).toEqual(saved.json());
  expect((await apply({...body,requestId:randomUUID()})).statusCode).toBe(409);
  const stages=await app.inject({url:'/api/v1/upcoming/reviewed-organization-stages',headers:{cookie}});
  expect(stages.json()).toContainEqual(expect.objectContaining({id:stage,teams:expect.arrayContaining([
   expect.objectContaining({providerTeamId:team,archive:{evidenceSha256:proof.evidenceSha256,decisionId:body.requestId}}),
   expect.objectContaining({providerTeamId:'137885',archive:expect.objectContaining({decisionId:null})})
  ])}));
 }finally{
  const reset=await app.inject({method:'POST',url:url(stage).replace('apply-archived-organization','reset-stage-organization'),
   headers:headers(),payload:{decisionId:body.requestId}});
  expect(reset.statusCode).toBe(200);
 }
});
test('stage evidence requires an owner decision and stays inside its stage',async()=>{
 const proof={name:'Synthetic stage team',externalTeamId:'73003',matchIds:['990123'],leagueId:'500',
  reviewedAt:'2024-01-02T00:00:00.000Z',evidenceSha256:'c'.repeat(64)};
 const lookup=vi.spyOn(reviewedStages,'reviewedStageOrganization').mockImplementation((stage,id)=>
  stage==='71001'&&id==='74002'?proof:undefined);
 const call=(action:string,payload:unknown,stage='71001',reqHeaders=headers())=>app.inject({method:'POST',
  url:`/api/v1/upcoming/tournaments/${stage}/teams/74002/catalogue/${action}`,headers:reqHeaders,payload});
 try{
  const body={externalTeamId:proof.externalTeamId,evidenceSha256:proof.evidenceSha256,rosterSha256:rosterSha,requestId:randomUUID(),confirmedByOwner:true};
  expect((await call('prepare',{})).json().stageOrganization).toEqual({...proof,decision:null});
  expect((await call('apply-stage-organization',body,'71001',{...headers(),'x-csrf-token':''})).statusCode).toBe(403);
  for(const changed of [{evidenceSha256:'b'.repeat(64)},{externalTeamId:'71'},{rosterSha256:'0'.repeat(64)}]){
   expect((await call('apply-stage-organization',{...body,...changed})).statusCode).toBe(409);
  }
  const saves=await Promise.all([call('apply-stage-organization',body),call('apply-stage-organization',body)]);
  expect(saves[0]!.statusCode,saves[0]!.body).toBe(200);
  expect(saves[1]!.json()).toEqual(saves[0]!.json());
  const {stageOrganization,historyOrganization,history}= (await call('prepare',{prepareHistory:true})).json();
  expect(stageOrganization).toEqual(saves[0]!.json());
  expect(historyOrganization).toBeUndefined();
  expect(history.teamId).toBe(stageOrganization.decision.localTeamId);
  const reset={decisionId:body.requestId};
  expect((await call('reset-stage-organization',reset,'71002')).statusCode).toBe(409);
  expect((await call('reset-stage-organization',reset)).statusCode).toBe(200);
  expect((await call('apply-stage-organization',body)).statusCode).toBe(409);
  expect((await call('prepare',{})).json().stageOrganization.decision).toBeNull();
 }finally{lookup.mockRestore();}
});
test('looks up both map sides for a tournament entrant and only saves an explicitly selected profile',async()=>{
 const base='/api/v1/upcoming/tournaments/71001/teams/74002/catalogue';
 const request=(path:string,payload:unknown,requestHeaders:Record<string,string>=headers())=>
  app.inject({method:'POST',url:base+'/'+path,payload,headers:requestHeaders});
 const lookup=(mapId:string)=>request('map-organizations',{mapId});
 expect((await request('tournament-maps',{})).json()).toEqual({status:'not_found',list:null});
 expect((await request('tournament-maps',{leagueId:'1'})).statusCode).toBe(400);
 expect((await request('tournament-maps',{},{cookie,origin:'http://localhost:5173'})).statusCode).toBe(403);
 expect((await request('map-organizations',{mapId:'920001'},{cookie,origin:'http://localhost:5173'})).statusCode).toBe(403);
 expect((await lookup('https://example.test/920001')).statusCode).toBe(400);
 expect(mapCalls).toEqual([]);
 const result=await lookup('920001');
 expect(result.statusCode,result.body).toBe(200);
 expect(result.json()).toMatchObject({mapId:'920001',source:{provider:'opendota'},status:'ready',sides:[
  {side:'radiant',externalTeamId:'71',name:'Synthetic Radiant'},
  {side:'dire',externalTeamId:'705',name:'Synthetic Dire'}
 ]});
 expect((await lookup('920001')).json()).toEqual(result.json());
 expect(result.json().sides[0]).not.toHaveProperty('players');
 const preview=await request('map-organizations',{mapId:'920001',includePlayers:true});
 expect(preview.statusCode,preview.body).toBe(200);
 expect(preview.json().sides[1].players).toHaveLength(5);
 expect(preview.json().sides[1].players[0]).toMatchObject({accountId:'505',heroId:'6',name:'Synthetic 5'});
 expect((await request('map-organizations',{mapId:'920001',includePlayers:true},{cookie,origin:'http://localhost:5173'})).statusCode).toBe(403);
 expect(mapCalls).toEqual(['map:920001']);
 expect((await lookup('920002')).json()).toMatchObject({status:'incomplete',sides:[]});
 expect((await lookup('920002')).json()).toMatchObject({status:'incomplete',sides:[]});
 expect(mapCalls.filter(key=>key==='map:920002')).toHaveLength(1);
 expect((await lookup('920003')).statusCode).toBe(503);
 expect((await lookup('920005')).json().sides[1]).toEqual({side:'dire',externalTeamId:null,name:null});
 const count=()=>sql<{n:number}>`SELECT count(*)::int n FROM tournament_history_organizations WHERE panda_team_id=74002`.execute(database.db);
 expect((await count()).rows[0]?.n).toBe(0);
 expect((await request('prepare',{prepareHistory:true})).json().history).toBeUndefined();
 const saved=await request('select-organization',{externalTeamId:result.json().sides[1].externalTeamId,
  rosterSha256:rosterSha,confirmedByOwner:true,requestId:randomUUID()});
 expect(saved.statusCode,saved.body).toBe(200);
 expect(saved.json()).toMatchObject({externalTeamId:'705',status:'confirmed',basis:'owner_selected_profile'});
 const runs=()=>sql<{id:string}>`SELECT r.id FROM history_refresh_runs r JOIN teams t ON t.id=r.team_id WHERE t.opendota_team_id=705`.execute(database.db);
 expect((await request('prepare',{editSaved:true,prepareHistory:true})).json().history).toBeUndefined();
 expect((await runs()).rows).toHaveLength(0);
 const prepared=await Promise.all([request('prepare',{prepareHistory:true}),request('prepare',{prepareHistory:true})]);
 expect(prepared[0]!.json().history.run).toMatchObject({status:'queued'});
 expect(prepared[1]!.json().history.run.id).toBe(prepared[0]!.json().history.run.id);
 expect((await runs()).rows).toHaveLength(1);
 expect((await request('reset-organization',{decisionId:saved.json().decisionId})).statusCode).toBe(200);
});
test('prepares tournament entrants before their pairing and never guesses the five from a nickname or shared registration',async()=>{
 const applied=await post('apply',input());expect(applied.statusCode).toBe(200);
 const binding=applied.json(),player=binding.players[0],second=binding.players[1];
 await sql`INSERT INTO heroes(id,localized_name,internal_name) VALUES(99001,'Synthetic hint','synthetic_hint')`.execute(database.db);
 for(const [id,days,pro,slot,account] of [
  [99001,1,true,128,player.accountId],[99002,2,true,0,player.accountId],[99003,3,false,128,player.accountId],
  [99004,46,true,128,player.accountId],[99005,-1,true,128,player.accountId],[99006,1,true,128,second.accountId]
 ] as const){
  await sql`INSERT INTO matches(id,dire_team_id,started_at,duration_seconds,radiant_win,is_pro,ingest_state)
   VALUES(${id},${binding.teamId},now()-make_interval(days=>${days}),60,true,${pro},'accepted')`.execute(database.db);
  await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id,source_account_id,player_name_snapshot)
   VALUES(${id},${slot},${slot===128?'dire':'radiant'},${player.playerId},99001,${account},'Alpha_The_Fourth')`.execute(database.db);
 }
 const catalogue=new PlayerCatalogueRepository(database.db);
 const hints=await catalogue.recentTeamAccounts('71',null);
 expect(hints).toHaveLength(1);expect(hints[0]).toMatchObject({account:{id:player.accountId},maps:1,matchId:'99001'});
 expect(await catalogue.recentTeamAccounts(null,binding.teamName)).toEqual(hints);
 const call=(id:string,action='prepare',payload:unknown={})=>app.inject({method:'POST',url:`/api/v1/upcoming/tournaments/71001/teams/${id}/catalogue/${action}`,headers:headers(),payload});
 const original=(await sql<{payload:{data:{providerTeamId:string;players:{providerPlayerId:string;name:string}[]}[]}}>`SELECT payload FROM upcoming_source_cache WHERE cache_key='tournament:71001'`.execute(database.db)).rows[0]!.payload;
 const first=original.data[0]!,newTeam={...first,providerTeamId:'74113',players:first.players.slice(0,5)};
 const write=async(data:typeof original.data)=>sql`UPDATE upcoming_source_cache SET payload=${JSON.stringify({...original,data})}::jsonb WHERE cache_key='tournament:71001'`.execute(database.db);
 try{
  const secondTeam=original.data[1]!;
  const renamed={...secondTeam,name:binding.teamName,players:secondTeam.players.map((p,i)=>i===0?{...p,name:'ATF'}:p)};
  await write([renamed]);
  const proposed=await call(renamed.providerTeamId);
  expect(proposed.statusCode,proposed.body).toBe(200);
  expect(proposed.json()).toMatchObject({status:'review',binding:null,recentAccounts:[{matchId:'99001'}]});
  expect(proposed.json().players[0]).toMatchObject({status:'suggested',candidates:[{id:player.accountId,reason:expect.stringContaining('99001')}]});
  await sql`INSERT INTO teams(name,opendota_team_id) VALUES(${binding.teamName},99001)`.execute(database.db);
  expect(await catalogue.recentTeamAccounts(null,binding.teamName)).toEqual([]);
  expect((await app.inject({url:'/api/v1/upcoming/tournaments',headers:{cookie}})).json()).toContainEqual(expect.objectContaining({id:'71001',label:expect.stringContaining('финал')}));
  await write([...original.data,newTeam]);
  expect((await call('74113')).json()).toMatchObject({status:'review',binding:null});
  expect((await call('74113','apply',input())).statusCode).toBe(400);
  expect((await call('74002')).json()).toMatchObject({status:'review',binding:null});
  await write([original.data[1]!,newTeam]);const count=fixture.calls.length;
  const auto=await call('74113');expect(auto.statusCode,auto.body).toBe(200);
  expect(auto.json()).toMatchObject({status:'ready',binding:{usable:true,revision:1,source:{selectionBasis:'previously_verified_player_links'}}});
  expect((await call('74113')).json().revision).toBe(1);expect(fixture.calls).toHaveLength(count);
  // An old automatic selection must not override a newly shared entrant.
  await write([newTeam,{...first,players:first.players.slice(0,1)}]);
  expect((await call('74113')).json()).toMatchObject({status:'review',binding:{usable:false,revision:1}});
  await write([newTeam]);
  expect((await call('74113')).json()).toMatchObject({status:'ready',binding:{usable:true,revision:1}});
  await write([{...newTeam,players:newTeam.players.slice(0,4)}]);
  expect((await call('74113')).json()).toMatchObject({status:'incomplete',binding:{usable:false}});
  expect((await call('999999')).statusCode).toBe(400);
  // An unfamiliar tournament name can show history from independently linked teammates.
  const entrant={...newTeam,name:'Synthetic alternate organization',providerTeamId:'74114',
   players:[...first.players.slice(0,3),...secondTeam.players.slice(0,2)]};
  await write([entrant]);
  await sql`INSERT INTO heroes(id,localized_name,internal_name)
   SELECT n,'Synthetic '||n,'synthetic_'||n FROM generate_series(99011,99014) n`.execute(database.db);
  async function historyMap(id:number,teamId:string,radiant:boolean){
   await sql`INSERT INTO matches(id,radiant_team_id,dire_team_id,started_at,duration_seconds,radiant_win,is_pro,ingest_state)
    VALUES(${id},${radiant?teamId:null},${radiant?null:teamId},now()-interval '4 days',60,true,true,'accepted')`.execute(database.db);
   for(const [i,p] of binding.players.slice(0,4).entries()){
    await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id,source_account_id)
     VALUES(${id},${(radiant?0:128)+i},${radiant?'radiant':'dire'},${p.playerId},${99011+i},${p.accountId})`.execute(database.db);
   }
  }
  await historyMap(99101,binding.teamId,true);
  expect((await call('74114')).json().recentAccounts).toEqual([]);
  await historyMap(99102,binding.teamId,false);
  await write([{...newTeam,name:binding.teamName}]);
  expect((await call('74113')).json().historyOrganization).toBeUndefined();
  await sql`UPDATE teams SET name='Synthetic separate organization' WHERE opendota_team_id=99001`.execute(database.db);
  expect((await call('74113')).json()).toMatchObject({status:'ready',
   historyOrganization:{status:'suggested',externalTeamId:'71',matchIds:expect.arrayContaining(['99101','99102'])}});
  const readyConfirm=await call('74113','confirm-organization',{externalTeamId:'71',rosterSha256:rosterSha,confirmedByOwner:true});
  expect(readyConfirm.statusCode,readyConfirm.body).toBe(200);
  expect((await call('74113','reset-organization',{decisionId:readyConfirm.json().decisionId})).statusCode).toBe(200);
  const readyAfterReset=(await call('74113')).json();
  expect(readyAfterReset).toMatchObject({status:'ready',binding:{usable:true,revision:1}});
  expect(readyAfterReset.historyOrganization).toBeUndefined();
  await write([entrant]);
  const fallback=await call('74114');expect(fallback.statusCode,fallback.body).toBe(200);
  const history=fallback.json().recentAccounts;
  expect(fallback.json()).toMatchObject({status:'review',binding:null});expect(history).toHaveLength(4);
  for(const row of history)expect(row).toMatchObject({maps:2,sharedRoster:true,teamName:binding.teamName});
  expect(fallback.json().historyOrganization).toMatchObject({status:'suggested',externalTeamId:'71',name:binding.teamName});
  const confirmOrg={externalTeamId:'71',rosterSha256:rosterSha,confirmedByOwner:true};
  expect((await call('74114','confirm-organization',{...confirmOrg,externalTeamId:'72'})).statusCode).toBe(409);
  expect((await call('74114','confirm-organization',{...confirmOrg,rosterSha256:'a'.repeat(64)})).statusCode).toBe(409);
  const links=binding.players.slice(0,3).map((p:{accountId:string;playerId:string})=>({accountId:p.accountId,localPlayerId:p.playerId}));
  expect(await catalogue.recentTeamAccounts(null,null,links.slice(0,2))).toEqual([]);
  expect(await catalogue.recentTeamAccounts('999999',null,links)).toEqual([]);
  const rival=await sql<{id:string}>`INSERT INTO teams(name,opendota_team_id) VALUES('Other organization',99002) RETURNING id`.execute(database.db);
  await historyMap(99103,rival.rows[0]!.id,false);
  expect((await call('74114')).json().recentAccounts).toEqual([]);
  expect((await call('74114','confirm-organization',confirmOrg)).statusCode).toBe(409);
  await sql`UPDATE matches SET is_pro=false WHERE id=99103`.execute(database.db);
  await write([{...entrant,name:'Other organization'}]);
  expect((await call('74114')).json().historyOrganization).toBeUndefined();
  expect((await call('74114','confirm-organization',confirmOrg)).statusCode).toBe(409);
  await write([entrant]);
  const previousCalls=fixture.calls.length;
  const parallel=await Promise.all([call('74114','confirm-organization',confirmOrg),call('74114','confirm-organization',confirmOrg)]);
  for(const saved of parallel){
   expect(saved.statusCode,saved.body).toBe(200);
   expect(saved.json()).toMatchObject({status:'confirmed',externalTeamId:'71'});
  }
  expect(fixture.calls).toHaveLength(previousCalls);
  const savedRows=await sql<{n:number}>`SELECT count(*)::int AS n FROM tournament_history_organizations WHERE panda_team_id=74114`.execute(database.db);
  expect(savedRows.rows[0]?.n).toBe(1);
  // A different tournament, same PandaScore team ID, different five, no shared-map quorum.
  expect((await app.inject({method:'POST',url:'/api/v1/upcoming/tournaments/71002/refresh',headers:headers(),payload:{}})).statusCode).toBe(200);
  const changed=(await app.inject({method:'POST',url:'/api/v1/upcoming/tournaments/71002/teams/74114/catalogue/prepare',headers:headers(),payload:{}})).json();
  expect(changed).toMatchObject({status:'review',binding:null,historyOrganization:{status:'confirmed',externalTeamId:'71'}});
  expect(changed.recentAccounts.length).toBeGreaterThan(0);
  const reset={decisionId:parallel[0]!.json().decisionId};
  const secondEventRoute='/api/v1/upcoming/tournaments/71002/teams/74114/catalogue/';
  expect((await app.inject({method:'POST',url:secondEventRoute+'reset-organization',headers:{cookie,origin:'http://localhost:5173'},payload:reset})).statusCode).toBe(403);
  expect((await call('74114','reset-organization',{decisionId:randomUUID()})).statusCode).toBe(409);
  expect((await app.inject({method:'POST',url:secondEventRoute+'reset-organization',headers:headers(),payload:reset})).statusCode).toBe(200);
  expect((await call('74114','reset-organization',reset)).statusCode).toBe(200);
  expect((await call('74114','confirm-organization',confirmOrg)).statusCode).toBe(409);
  const resetState=(await call('74114')).json();
  expect(resetState).toMatchObject({status:'review',binding:null,recentAccounts:[]});
  expect(resetState.historyOrganization).toBeUndefined();
  const afterReset=(await app.inject({method:'POST',url:secondEventRoute+'prepare',headers:headers(),payload:{}})).json();
  expect(afterReset.historyOrganization).toBeUndefined();
  expect(afterReset.recentAccounts).toEqual([]);
  await sql`UPDATE matches SET is_pro=true WHERE id=99103`.execute(database.db);
  await historyMap(99104,rival.rows[0]!.id,true);
  const alternative=(await call('74114')).json();
  expect(alternative.historyOrganization).toMatchObject({status:'suggested',externalTeamId:'99002'});
  const replacement=await call('74114','confirm-organization',{...confirmOrg,externalTeamId:'99002'});
  expect(replacement.statusCode,replacement.body).toBe(200);
  expect((await call('74114','reset-organization',reset)).statusCode).toBe(409);
  const reviewed=await sql<{active:boolean}>`SELECT revoked_at IS NULL AS active FROM tournament_history_organizations
   WHERE panda_team_id=74114 ORDER BY opendota_team_id`.execute(database.db);
  expect(reviewed.rows).toEqual([{active:false},{active:true}]);
  const manual=(externalTeamId:string)=>({externalTeamId,rosterSha256:rosterSha,requestId:randomUUID(),confirmedByOwner:true});
  // Manual selection is available for an already prepared five, with only profile evidence.
  await write([{...newTeam,name:'Different name for the ready five'}]);
  expect((await call('74113','search',{kind:'teams',query:'Profile-only'})).json().items).toContainEqual(expect.objectContaining({id:'704'}));
  expect((await call('74113','search',{kind:'teams',query:'704'})).json().items).toContainEqual(expect.objectContaining({id:'704'}));
  const beforeInvalid=(await call('74113')).json().historyOrganization;
  expect((await call('74113','select-organization',{...manual('704'),rosterSha256:'a'.repeat(64)})).statusCode).toBe(409);
  expect((await call('74113','select-organization',manual('999999'))).statusCode).toBe(503);
  expect((await call('74113')).json().historyOrganization).toEqual(beforeInvalid);
  const selection=manual('704');
  const savedManual=await call('74113','select-organization',selection);
  expect(savedManual.statusCode,savedManual.body).toBe(200);
  expect(savedManual.json()).toMatchObject({decisionId:selection.requestId,status:'confirmed',basis:'owner_selected_profile',externalTeamId:'704',matchIds:[]});
  const localTeamId=savedManual.json().localTeamId;
  expect(localTeamId).toMatch(/^[1-9][0-9]*$/);
  const status=await app.inject({url:`/api/v1/teams/${localTeamId}/history-refresh`,headers:{cookie}});
  expect(status.statusCode,status.body).toBe(200);
  expect(status.json()).toMatchObject({teamId:localTeamId,available:true,run:null,localHistory:{totalMaps:0,recentMaps:0}});
  expect((await call('74113','select-organization',selection)).json()).toEqual(savedManual.json());
  expect((await call('74113','select-organization',manual('71'))).statusCode).toBe(409);
  expect((await call('74113')).json()).toMatchObject({status:'ready',binding:{usable:true,revision:1}});
  expect((await call('74113','reset-organization',{decisionId:selection.requestId})).statusCode).toBe(200);
  expect((await call('74113','select-organization',selection)).statusCode).toBe(409);
  const restored=await call('74113','select-organization',manual('71'));
  expect(restored.statusCode,restored.body).toBe(200);
  expect(restored.json()).toMatchObject({basis:'owner_selected_profile',externalTeamId:'71'});
  const proof=await sql`SELECT profile_sha256,profile_fetched_at FROM tournament_history_organizations WHERE decision_id=${selection.requestId}::uuid`.execute(database.db);
  expect(proof.rows).toMatchObject([{profile_sha256:expect.stringMatching(/^[a-f0-9]{64}$/),profile_fetched_at:expect.any(Date)}]);
  await write([entrant]);
  expect((await call('74114','reset-organization',{decisionId:replacement.json().decisionId})).statusCode).toBe(200);
  const manualHistory=await call('74114','select-organization',manual('71'));
  expect(manualHistory.statusCode,manualHistory.body).toBe(200);
  const sharedHistory=await app.inject({method:'POST',url:secondEventRoute+'prepare',headers:headers(),payload:{}});
  expect(sharedHistory.json()).toMatchObject({status:'review',binding:null,
   historyOrganization:{basis:'owner_selected_profile',externalTeamId:'71'},recentAccounts:expect.arrayContaining([expect.objectContaining({teamName:binding.teamName})])});
  expect((await call('74114')).json().historyComparison).toBeNull();

  const {rows:[standIn]}=await sql<{id:string}>`INSERT INTO players(nickname,opendota_account_id)
   VALUES('Synthetic stand-in',990001) RETURNING id`.execute(database.db);
  const five:{playerId:string;accountId:string}[]=[...binding.players.slice(0,4),{playerId:standIn!.id,accountId:'990001'}];
  for(const [id,minutes,pro,size] of [[99201,180,true,5],[99202,90,true,4],[99203,60,false,5],[99204,1,true,5]] as const){
   await sql`INSERT INTO matches(id,radiant_team_id,started_at,duration_seconds,radiant_win,is_pro,ingest_state)
    VALUES(${id},${binding.teamId},now()-make_interval(mins=>${minutes}),120,true,${pro},'accepted')`.execute(database.db);
   for(const [slot,p] of five.slice(0,size).entries()){
    await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id,source_account_id,player_name_snapshot)
     VALUES(${id},${slot},'radiant',${p.playerId},99001,${p.accountId},${'In-game '+p.accountId})`.execute(database.db);
   }
  }
  await write([{...entrant,players:entrant.players.map((p,i)=>i===3?{...p,name:'In-game 990001'}:p)}]);
  const comparison=(await call('74114')).json().historyComparison;
  expect(comparison).toMatchObject({mapId:'99201',side:'radiant',
   registration:[...binding.players.slice(0,3).map((p:{accountId:string})=>({accountId:p.accountId,status:'played'})),
    {accountId:null,status:'unverified'},{accountId:null,status:'unverified'}],
   mapPlayers:five.map(p=>({accountId:p.accountId,name:'In-game '+p.accountId}))});
  await write([newTeam]);
  const readyComparison=(await call('74113')).json();
  expect(readyComparison).toMatchObject({status:'ready',historyComparison:{mapId:'99201',
   registration:[...binding.players.slice(0,4).map((p:{accountId:string})=>({accountId:p.accountId,status:'played'})),
    {accountId:binding.players[4].accountId,status:'absent'}]}});
  const withReserve={...newTeam,players:first.players};
  await write([withReserve]);
  const unconfirmedRoles=(await call('74113')).json();
  expect(unconfirmedRoles).toMatchObject({players:[],roleReadiness:'not_confirmed'});
  expect(unconfirmedRoles.confirmedRoles).toBeUndefined();
  const opened=await call('74113','prepare',{editSaved:true});
  expect(opened.statusCode,opened.body).toBe(200);
  const edit=opened.json();
  expect(edit).toMatchObject({status:'ready',revision:1,binding:{usable:true,players:expect.arrayContaining([
   expect.objectContaining({accountId:'1005'})
  ])}});
  expect(edit.players).toHaveLength(6);
  expect(edit.players.slice(0,5).map((p:{status:string})=>p.status)).toEqual(Array(5).fill('linked'));
  expect(edit.players[5].candidates).toContainEqual(expect.objectContaining({id:'1006'}));
  const templatePath='/api/v1/teams/'+edit.binding.teamId+'/lineup-template';
  const general=await app.inject({method:'POST',url:templatePath,headers:headers(),payload:{
   requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
   lineup:edit.binding.players.map((p:{playerId:string},i:number)=>({playerId:p.playerId,rolePos:5-i}))
  }});
  expect(general.statusCode,general.body).toBe(200);
  const reused=(await call('74113')).json();
  expect(reused).toMatchObject({roleReadiness:'confirmed',confirmedRoles:general.json().lineup,generalRolesConfirmedAt:general.json().confirmedAt});
  expect(reused.roleRevision).toBeUndefined();
  const template=await app.inject({method:'POST',url:templatePath,headers:headers(),payload:{
   requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
   scope:{tournamentId:'71001',providerTeamId:'74113',bindingRevision:edit.binding.revision},
   lineup:edit.binding.players.map((p:{playerId:string},i:number)=>({playerId:p.playerId,rolePos:i+1}))
  }});
  expect(template.statusCode,template.body).toBe(200);
  expect((await call('74113')).json()).toMatchObject({status:'ready',roleReadiness:'confirmed',confirmedRoles:template.json().lineup});
  const templateBefore=(await app.inject({url:templatePath,headers:{cookie}})).json();
  const revised={
   requestId:randomUUID(),providerTeamId:'74113',teamProvider:'pandascore',teamId:'74113',expectedRevision:edit.revision,
   confirmedByOwner:true,rosterSha256:edit.rosterSha256,registrySha256:edit.registrySha256,
   players:[...edit.players.slice(0,4).map((p:{providerPlayerId:string;linkToken:string;candidates:{id:string;localPlayerId:string}[]})=>({
    providerPlayerId:p.providerPlayerId,linkToken:p.linkToken,accountId:p.candidates[0]!.id,localPlayerId:p.candidates[0]!.localPlayerId
   })),{providerPlayerId:edit.players[5].providerPlayerId,linkToken:edit.players[5].linkToken,accountId:'1006'}]
  };
  expect((await call('74113','apply',{...revised,expectedRevision:0})).statusCode).toBe(409);
  const appliedEdit=await call('74113','apply',revised);
  expect(appliedEdit.statusCode,appliedEdit.body).toBe(200);
  expect(appliedEdit.json()).toMatchObject({revision:2,usable:true,players:expect.arrayContaining([expect.objectContaining({accountId:'1006'})])});
  expect(appliedEdit.json().players.map((p:{accountId:string})=>p.accountId)).not.toContain('1005');
  expect((await call('74113','apply',revised)).json()).toEqual(appliedEdit.json());
  expect((await app.inject({url:templatePath,headers:{cookie}})).json()).toEqual(templateBefore);
  const changedRoles=(await call('74113')).json();
  expect(changedRoles).toMatchObject({status:'ready',revision:2,roleReadiness:'not_confirmed'});
  expect(changedRoles.confirmedRoles).toBeUndefined();
  const newTemplate=await app.inject({method:'POST',url:templatePath,headers:headers(),payload:{
   requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
   scope:{tournamentId:'71001',providerTeamId:'74113',bindingRevision:appliedEdit.json().revision},
   lineup:appliedEdit.json().players.map((p:{playerId:string},i:number)=>({playerId:p.playerId,rolePos:i+1})).reverse()
  }});
  expect(newTemplate.statusCode,newTemplate.body).toBe(200);
  expect((await call('74113','prepare',{editSaved:true})).json()).toMatchObject({
   status:'ready',revision:2,roleReadiness:'confirmed',confirmedRoles:newTemplate.json().lineup
  });
  await write([{...withReserve,players:withReserve.players.filter(p=>p.providerPlayerId!==edit.players[5].providerPlayerId)}]);
  const changedRegistration=(await call('74113')).json();
  expect(changedRegistration).toMatchObject({status:'review',binding:{usable:false}});
  expect(changedRegistration.roleReadiness).toBeUndefined();
  expect(changedRegistration.confirmedRoles).toBeUndefined();
 }finally{await write(original.data);}
});

test('saves stable same-side pro roles once and prefers later owner edits',async()=>{
 const prepare=(payload={})=>app.inject({method:'POST',url:'/api/v1/upcoming/tournaments/71001/teams/74001/catalogue/prepare',headers:headers(),payload});
 const initial=(await prepare()).json();
 const binding=RosterCatalogueBindingSchema.parse(initial.binding);
 const count=async()=>Number((await sql<{n:string}>`SELECT count(*) AS n FROM automatic_lineup_roles WHERE team_id=${binding.teamId}`.execute(database.db)).rows[0]!.n);
 const seed=async(id:number,{pro=true,split=false,days=1,swapped=false}={})=>{
  const startedAt=new Date(Math.floor(Date.now()/1000)*1000-days*86400000).toISOString();
  await sql`INSERT INTO matches(id,radiant_team_id,started_at,is_pro,ingest_state,duration_seconds,radiant_win)
    VALUES(${id},${binding.teamId},${startedAt},${pro},'accepted',1800,true)`.execute(database.db);
  const gpm=swapped?[250,650,500,300,600]:[600,650,500,300,250];
  const players=binding.players.map((p,i)=>({player_slot:split&&i<2?128+i:i,account_id:p.accountId,lane_role:[1,2,3,3,1][i],gold_per_min:gpm[i]}));
  for(const [i,p] of players.entries())await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id,source_account_id,gpm)
    VALUES(${id},${p.player_slot},${p.player_slot<128?'radiant':'dire'},${binding.players[i]!.playerId},99001,${p.account_id},${p.gold_per_min})`.execute(database.db);
  const payload=JSON.stringify({match_id:id,start_time:Date.parse(startedAt)/1000,duration:1800,radiant_win:true,players});
  const hash=createHash('sha256').update(payload).digest('hex');
  await sql`INSERT INTO provider_ingest_receipts(provider,provider_match_id,canonical_match_id,adapter_version,normalizer_version,
    context_sha256,payload_sha256,fetched_at,source_payload,status,reasons)
    VALUES('opendota',${id},${id},'synthetic','synthetic',${hash},${hash},now(),${payload}::jsonb,'accepted','[]')`.execute(database.db);
 };
 for(const [id,options] of [[99501,{}],[99502,{}],[99503,{pro:false}],[99504,{split:true}],[99505,{days:31}]] as const)await seed(id,options);
 expect((await prepare()).json().roleReadiness).toBe('not_confirmed');
 expect(await count()).toBe(0);
 await seed(99506);
 const [first,repeat]=await Promise.all([prepare(),prepare()]);
 expect(first.statusCode,first.body).toBe(200);
 const prepared=first.json();
 expect(prepared).toMatchObject({roleReadiness:'automatic',automaticRoles:{source:'pro_maps',mapCount:3}});
 expect(prepared.confirmedRoles).toBeUndefined();
 expect(repeat.json().automaticRoles).toEqual(prepared.automaticRoles);
 expect(await count()).toBe(1);
 const ids=binding.players.map(p=>p.playerId);
 const path='/api/v1/teams/'+binding.teamId+'/lineup-template';
 const read=(players:string[])=>app.inject({url:path+'?playerIds='+players.join(',')+'&tournamentId=71001&providerTeamId=74001&bindingRevision='+binding.revision,headers:{cookie}});
 expect((await read([...ids].reverse())).json()).toMatchObject({current:null,automatic:prepared.automaticRoles});
 expect((await read([...ids.slice(0,4),'99999'])).json().automatic).toBeUndefined();
 const evidence=(await sql<{evidence:{matchId:string}[]}>`SELECT evidence FROM automatic_lineup_roles WHERE team_id=${binding.teamId}`.execute(database.db)).rows[0]!.evidence;
 expect(evidence.map(e=>e.matchId).sort()).toEqual(['99501','99502','99506']);
 const fresh=(await prepare({prepareHistory:true})).json();
 expect(fresh.history).toMatchObject({available:true,run:null});
 await sql`INSERT INTO history_refresh_runs(id,owner_user_id,team_id,provider_team_id,status,processed,accepted,duplicates,finished_at)
   SELECT ${randomUUID()}::uuid,id,${binding.teamId},71,'completed',1,1,1,clock_timestamp() FROM app_users`.execute(database.db);
 expect((await read(ids)).json().automatic).toEqual(prepared.automaticRoles);
 await seed(99507,{swapped:true});
 const runId=randomUUID();
 await sql`INSERT INTO history_refresh_runs(id,owner_user_id,team_id,provider_team_id,status,processed,accepted,finished_at,next_allowed_at)
   SELECT ${runId}::uuid,id,${binding.teamId},71,'completed',1,1,clock_timestamp(),clock_timestamp()-interval '1 minute' FROM app_users`.execute(database.db);
 expect((await read(ids)).json().automatic).toBeUndefined();
 expect((await prepare({prepareHistory:true})).json()).toMatchObject({roleReadiness:'not_confirmed',history:{run:{id:runId,status:'completed'},retryAt:null}});
 expect(await count()).toBe(1);
 const lineup=ids.map((playerId,i)=>({playerId,rolePos:5-i}));
 const edited=await app.inject({method:'POST',url:path,headers:headers(),payload:{lineup,expectedRevision:0,requestId:randomUUID(),confirmedByOwner:true,scope:{tournamentId:'71001',providerTeamId:'74001',bindingRevision:binding.revision}}});
 expect(edited.statusCode,edited.body).toBe(200);
 const reviewed=(await prepare()).json();
 expect(reviewed).toMatchObject({roleReadiness:'confirmed',confirmedRoles:lineup});
 expect(reviewed.automaticRoles).toBeUndefined();
 expect((await read(ids)).json().automatic).toBeUndefined();
 expect(await count()).toBe(1);

 const expire=await sql`UPDATE upcoming_source_cache SET expires_at=now()-interval '1 minute'
  WHERE cache_key='tournament:71001' RETURNING payload`.execute(database.db);
 const stale=await prepare();
 expect(stale.statusCode,stale.body).toBe(200);
 expect(stale.json()).toMatchObject({status:'ready',binding:{usable:true},roleReadiness:'confirmed',confirmedRoles:lineup});
 expect((await prepare({editSaved:true})).statusCode).toBe(409);
 const cached=await sql`SELECT payload FROM upcoming_source_cache WHERE cache_key='tournament:71001'`.execute(database.db);
 expect(cached.rows).toEqual(expire.rows);
 expect(await count()).toBe(1);
});
