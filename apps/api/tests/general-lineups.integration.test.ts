import {randomUUID} from 'node:crypto';
import {expect,test,vi} from 'vitest';
import {sql,RosterCatalogueRepository,IdentityRepository,PlayerCatalogueRepository} from '@dota/db';
import {collect} from '../src/modules/lineup-sync/snapshot';
import {prepareTeam} from '../../../tools/preparation/vps/cycle.mjs';
import {testDatabase} from '../../../tests/helpers/postgres';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../tests/helpers/upcoming';
import {syntheticCatalogue} from '../../../tests/helpers/roster-catalogue';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
import * as transport from '../src/modules/lineup-sync/transport';

type Database=Awaited<ReturnType<typeof testDatabase>>;
const catalogue='/api/v1/upcoming/70001/catalogue';
async function operator(local:Database,device:string){
 const password=randomUUID(),login='synthetic-'+device,fixture=syntheticCatalogue();
 await new AuthService(local.db).provision(login,password);
 const config=readConfig({DATABASE_URL:local.url,PANDASCORE_API_TOKEN:scheduleToken,
   RESEARCH_DATABASE_URL:'postgres://localhost/dota_registry',LINEUP_SYNC_ORIGIN:device,
   LINEUP_SYNC_DATABASE:new URL(local.url).pathname.slice(1)});
 const [match]=syntheticSchedule();
 const schedule=[match,{...match,id:70002,tournament:{id:71002,name:'Second stage'}}];
 const app=await buildApp(config,{logger:false,catalogueProvider:fixture.provider,
   pandascoreFetch:async url=>Response.json(url.pathname.endsWith('/rosters')?syntheticRosters():schedule)});
 const origin='http://localhost:5173';
 const auth=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{login,password}});
 const headers={origin,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; '),'x-csrf-token':auth.json().csrfToken};
 const get=(url:string)=>app.inject({method:'GET',url,headers});
 const post=(url:string,payload:object)=>app.inject({method:'POST',url,headers,payload});
 for(const url of ['/api/v1/upcoming/refresh','/api/v1/upcoming/tournaments/71001/refresh']){
  expect((await post(url,{})).statusCode).toBe(200);
 }
 const state=(await get(catalogue)).json();
 const accounts=(sharedRevision:number)=>({requestId:randomUUID(),providerTeamId:'74001',teamId:'71',expectedRevision:0,
   sharedRevision,rosterSha256:state.rosterSha256,registrySha256:fixture.registry.source.payloadSha256,
   players:Array.from({length:5},(_,i)=>({providerPlayerId:String(75001+i),accountId:String(1001+i)})),confirmedByOwner:true});
 return {app,get,post,accounts};
}

test('owner can confirm five verified local accounts once without assigning roles',async()=>{
 const local=await testDatabase(),server=await testDatabase();
 let client:Awaited<ReturnType<typeof operator>>|undefined;
 try{
  vi.spyOn(transport,'withOperations').mockImplementation(async(_address,_dir,action)=>action(server.db));
  client=await operator(local,'pc1');
  const {post,accounts}=client;
  const owner=(await sql<{id:string}>`SELECT id FROM app_users WHERE account_role='owner'`.execute(local.db)).rows[0]!.id;
  const players=[];
  for(let i=0;i<5;i++){
   const accountId=String(2001+i),providerPlayerId=String(75011+i);
   const {id}= (await sql<{id:string}>`INSERT INTO players(nickname,opendota_account_id)
     VALUES('duplicate',${accountId}) RETURNING id`.execute(local.db)).rows[0]!;
   const knownAt='2026-01-02T00:00:00.000Z';
   await new IdentityRepository(local.db).appendAccountEvidence({playerId:id,externalAccountId:accountId,
    provider:'opendota',source:'synthetic',evidenceRef:'synthetic:'+accountId,status:'verified',knownAt,eventAt:null,fetchedAt:knownAt});
   const link=await new PlayerCatalogueRepository(local.db).link(owner,providerPlayerId);
   players.push({accountId,providerPlayerId,localPlayerId:id,linkToken:link.token});
  }
  const path='/api/v1/upcoming/tournaments/71001/teams/74002/catalogue/confirm-accounts';
  const request={...accounts(0),teamProvider:'pandascore',providerTeamId:'74002',teamId:'74002',registrySha256:null,players};
  for(const body of [{...request,sharedRevision:1},{...request,players:players.map(p=>({...p,linkToken:undefined}))},
    {...request,rosterSha256:'0'.repeat(64)},{...request,players:players.map(p=>({...p,linkToken:'0'.repeat(64)}))}]){
   expect([400,409]).toContain((await post(path,body)).statusCode);
  }
  expect((await sql`SELECT id FROM provider_player_links`.execute(local.db)).rows).toHaveLength(0);
  const response=await post(path,request);
  expect(response.statusCode,response.body).toBe(200);
  expect(response.json().usable).toBe(true);
  expect((await post(path,request)).statusCode).toBe(200);
  expect((await post(path,{...request,requestId:randomUUID()})).statusCode).toBe(409);
  expect((await sql`SELECT id FROM provider_player_links`.execute(local.db)).rows).toHaveLength(5);
  expect((await sql`SELECT id FROM expected_roster_catalogue_bindings`.execute(local.db)).rows).toHaveLength(1);
 }finally{
  vi.restoreAllMocks();await client?.app.close();await local.close();await server.close();
 }
},90000);

test('two owner APIs share revisions and recover a lost acknowledgement without a second write',async()=>{
 const databases:Database[]=[],clients:Awaited<ReturnType<typeof operator>>[]=[];
 try{
  for(let i=0;i<3;i++)databases.push(await testDatabase());
  const [server,first,second]=databases as [Database,Database,Database];
  let lost=false;
  vi.spyOn(transport,'withOperations').mockImplementation(async(_address,_dir,action)=>{
   const result=await action(server.db);
   if(lost&&typeof result==='number'){lost=false;throw Error('lost acknowledgement');}
   return result;
  });
  await sql`INSERT INTO players(nickname) VALUES('unrelated')`.execute(second.db);
  clients.push(await operator(first,'pc1'));
  clients.push(await operator(second,'pc2'));
  const [a,b]=clients as [typeof clients[number],typeof clients[number]];
  const apply=catalogue+'/apply';
  const original=a.accounts(0);
  const saved=await a.post(apply,original);
  expect(saved.statusCode,saved.body).toBe(200);
  expect((await a.post(apply,original)).statusCode).toBe(200);
  expect((await b.post(apply,b.accounts(0))).statusCode).toBe(409);
  expect((await sql`SELECT id FROM expected_roster_catalogue_bindings`.execute(second.db)).rows).toHaveLength(0);
  const state=(await b.get(catalogue)).json().teams[0];
  expect(state.sharedRevision).toBe(1);
  const adopted=await b.post(apply,b.accounts(state.sharedRevision));
  expect(adopted.statusCode,adopted.body).toBe(200);
  const path=(team:string)=>'/api/v1/teams/'+team+'/lineup-template';
  const urlA=path(saved.json().teamId),urlB=path(adopted.json().teamId);
  const roles=(players:{playerId:string}[],reverse=false)=>({requestId:randomUUID(),sharedRevision:2,expectedRevision:0,
   confirmedByOwner:true,lineup:players.map((p,i)=>({playerId:p.playerId,rolePos:reverse?5-i:i+1}))});
  const firstWrite=roles(saved.json().players);
  lost=true;
  expect((await a.post(urlA,firstWrite)).statusCode).toBe(503);
  expect((await a.get(urlA)).json().current).toBeNull();
  expect((await a.post(urlA,firstWrite)).statusCode).toBe(200);
  const peer=(await b.get(urlB)).json();
  expect(peer.shared).toMatchObject({revision:3,roles:{lineup:roles(adopted.json().players).lineup}});
  const change=roles(adopted.json().players,true);
  expect((await b.post(urlB,change)).statusCode).toBe(409);
  expect((await b.post(urlB,{...change,sharedRevision:3})).statusCode).toBe(200);
  expect((await a.get(urlA)).json().shared.revision).toBe(4);
  const pairs=original.players;
  const write=(id:string)=>sql`SELECT preparation_authority.save_general_lineup(74001,4,${id}::uuid,'accounts',${JSON.stringify(pairs)}::jsonb)`.execute(server.db);
  const concurrent=await Promise.allSettled([write(randomUUID()),write(randomUUID())]);
  expect(concurrent.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  await expect(write(original.requestId)).rejects.toThrow('general_lineup_conflict');
  await expect(sql`SELECT preparation_authority.save_general_lineup(74001,5,${randomUUID()}::uuid,'accounts',${JSON.stringify(Array(5).fill(pairs[0]))}::jsonb)`.execute(server.db)).rejects.toThrow('invalid_general_lineup');
  expect((await sql`SELECT revision FROM preparation_authority.general_lineups`.execute(server.db)).rows).toHaveLength(5);

  const inbox='/api/v1/upcoming/preparation-inbox',reviewPath='/api/v1/upcoming/tournaments/71001/teams/74001/catalogue/';
  await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at)
    VALUES(71001,1,now()+interval '1 hour',now()-interval '1 minute'),(71002,2,now()-interval '1 hour',now())`.execute(server.db);
  await sql`WITH r AS (INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
    VALUES(71001,1,'pandascore','{}',encode(sha256(convert_to('{}','UTF8')),'hex'),now()) RETURNING id)
    INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons,general_revision,decision_revision,checked_at)
    SELECT 71001,id,team,status,ARRAY['roles_missing'],rev,decision,checked FROM r CROSS JOIN
      (VALUES (74001,'review',5,NULL,now()),(74002,'ready',NULL,1,now()),(74003,'review',NULL,NULL,now()-interval '1 day'))
        t(team,status,rev,decision,checked)`.execute(server.db);
  const pending=await a.get(inbox);
  expect(pending.statusCode,pending.body).toBe(200);
  expect(pending.json()).toMatchObject({activeStages:1,issues:[{providerTeamId:'74001',reasons:['roles_missing']}]});
  const edit=await a.post(reviewPath+'review-five',{});
  expect(edit.statusCode,edit.body).toBe(200);
  const {team}=edit.json();
  const save=(data:object)=>a.post(reviewPath+'save-five',data);
  const submission={catalogue:{...a.accounts(5),expectedRevision:team.revision,players:original.players.map(p=>({...p,
    linkToken:team.players.find((u:{providerPlayerId:string})=>u.providerPlayerId===p.providerPlayerId).linkToken}))},
    expectedRoleRevision:team.generalRoleRevision,
    roles:original.players.map(({providerPlayerId},i)=>({providerPlayerId,rolePos:i+1})).reverse()};
  expect((await save({...submission,roles:Array(5).fill(submission.roles[0])})).statusCode).toBe(400);
  expect((await save({...submission,expectedRoleRevision:999})).statusCode).toBe(409);
  expect((await save({...submission,catalogue:{...submission.catalogue,sharedRevision:4}})).statusCode).toBe(409);
  expect((await a.get(catalogue)).json().teams[0].binding.revision).toBe(team.revision);
  lost=true;
  expect((await save(submission)).statusCode).toBe(503);
  const retry=await save(submission);
  expect(retry.statusCode,retry.body).toBe(200);
  expect(retry.headers['x-lineup-role-revision']).toBeUndefined();
  expect((await save(submission)).json().revision).toBe(team.revision+1);
  expect((await a.get(inbox)).json()).toMatchObject({issues:[],pendingChecks:1});
  await sql`INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons)
    SELECT stage,receipt_id,74999,'review',ARRAY['account_link_missing']
    FROM preparation_authority.worker_results WHERE provider_team_id=74001`.execute(server.db);
  const standby=await a.get(inbox);
  expect(standby.statusCode,standby.body).toBe(200);
  expect(standby.json().issues).toMatchObject([{providerTeamId:'74999',name:null}]);
  expect((await b.get(urlB)).json().shared).toMatchObject({revision:7,roles:{lineup:roles(adopted.json().players).lineup}});
  expect((await a.post(reviewPath+'prepare',{})).json()).toMatchObject({roleReadiness:'confirmed'});

  // The same five can have different roles on this stage without overwriting the shared template.
  const stageRequest=async()=>{
   const {team:next}=(await a.post(reviewPath+'review-five',{})).json();
   return {saveScope:'stage',expectedRoleRevision:next.roleRevision??0,
    catalogue:{...a.accounts(7),expectedRevision:next.revision,players:original.players.map(p=>({...p,
     linkToken:next.players.find((u:{providerPlayerId:string})=>u.providerPlayerId===p.providerPlayerId).linkToken}))},
    roles:original.players.map(({providerPlayerId},i)=>({providerPlayerId,rolePos:5-i}))};
  };
  const stage=await stageRequest();
  expect((await save({...stage,tournamentId:'71002'})).statusCode).toBe(400);
  expect((await save({...stage,saveScope:'unknown'})).statusCode).toBe(400);
  expect((await save({...stage,expectedRoleRevision:999})).statusCode).toBe(409);
  const swapped=stage.catalogue.players.map((p,i,all)=>({...p,accountId:all[4-i]!.accountId}));
  expect((await save({...stage,catalogue:{...stage.catalogue,players:swapped}})).statusCode).toBe(409);
  const scoped=await save(stage);
  expect(scoped.statusCode,scoped.body).toBe(200);
  expect(scoped.json()).toMatchObject({source:{tournamentId:'71001'},revision:stage.catalogue.expectedRevision+1});
  expect((await save(stage)).json()).toEqual(scoped.json());
  expect((await save({...stage,saveScope:'general'})).statusCode).toBe(409);
  expect((await save({...stage,catalogue:{...stage.catalogue,requestId:randomUUID()}})).statusCode).toBe(409);
  const secondStage=reviewPath.replace('71001','71002');
  expect((await a.post('/api/v1/upcoming/tournaments/71002/refresh',{})).statusCode).toBe(200);
  const other=await a.post(secondStage+'review-five',{});
  expect(other.statusCode,other.body).toBe(200);
  expect(other.json().team).toMatchObject({revision:scoped.json().revision,binding:{revision:retry.json().revision},
    roleReadiness:'confirmed',confirmedRoles:firstWrite.lineup});
  expect(other.json().team.roleRevision).toBeUndefined();
  expect((await a.post(secondStage+'save-five',stage)).statusCode).toBe(409);
  const current=(await a.post(reviewPath+'review-five',{})).json().team;
  expect(current.confirmedRoles).toEqual(firstWrite.lineup.map(p=>({...p,rolePos:6-p.rolePos})));
  const next=await stageRequest();
  expect(next.expectedRoleRevision).toBeGreaterThan(0);
  expect(scoped.headers['x-lineup-role-revision']).toBe(String(next.expectedRoleRevision));
  expect((await save({...next,expectedRoleRevision:0})).statusCode).toBe(409);
  expect((await save({...next,saveScope:'general'})).statusCode).toBe(409);
  const edited=await save({...next,roles:submission.roles});
  expect(edited.statusCode,edited.body).toBe(200);
  expect(Number(edited.headers['x-lineup-role-revision'])).toBeGreaterThan(next.expectedRoleRevision);
  const replay=await save(stage);
  expect(replay.statusCode,replay.body).toBe(200);
  expect(replay.headers['x-lineup-role-revision']).toBe(scoped.headers['x-lineup-role-revision']);
  expect(replay.headers['x-lineup-stage-check']).toBe(scoped.headers['x-lineup-stage-check']);
  expect(edited.headers['x-lineup-stage-check']).not.toBe(scoped.headers['x-lineup-stage-check']);
  const owner=(await sql<{id:string}>`SELECT id FROM app_users WHERE account_role='owner'`.execute(first.db)).rows[0]!.id;
  const repo=new RosterCatalogueRepository(first.db);
  expect(await repo.latest(owner,'74001','71002')).toBeNull();
  expect((await repo.latest(owner,'74001'))?.revision).toBe(retry.json().revision);
  expect((await repo.latest(owner,'74001','71001'))?.revision).toBe(scoped.json().revision+1);
  const items=await collect(first.db);
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({tournamentId:'71001',
   bindingRevision:edited.json().revision,roleRevision:Number(edited.headers['x-lineup-role-revision']),
   lineup:expect.objectContaining({tournamentId:'71001'})})]));
  expect((await a.get(urlA)).json().current.lineup).toEqual(firstWrite.lineup);
  expect((await b.get(urlB)).json().shared.revision).toBe(7);

  // First ever confirmation is stage-only. Reusable identities must not auto-publish the five.
  const beta=reviewPath.replace('74001','74002');
  const entry=(await a.post(beta+'review-five',{})).json().team;
  const members=Array.from({length:5},(_,i)=>({providerPlayerId:String(75011+i),accountId:String(1007+i),
    linkToken:entry.players.find((u:{providerPlayerId:string})=>u.providerPlayerId===String(75011+i)).linkToken}));
  const created=await a.post(beta+'save-five',{saveScope:'stage',expectedRoleRevision:0,
    catalogue:{...a.accounts(0),teamId:'72',providerTeamId:'74002',players:members,rosterSha256:entry.rosterSha256},
    roles:members.map(({providerPlayerId},i)=>({providerPlayerId,rolePos:i+1}))});
  expect(created.statusCode,created.body).toBe(200);
  expect((await a.post(beta+'prepare',{})).json()).toMatchObject({roleReadiness:'confirmed',revision:1});
  const elsewhere=await a.post(beta.replace('71001','71002')+'prepare',{});
  expect(elsewhere.statusCode,elsewhere.body).toBe(200);
  expect(elsewhere.json()).toMatchObject({binding:null,revision:1,status:'review'});
  expect(await repo.latest(owner,'74002')).toBeNull();
  expect((await a.get(path(created.json().teamId))).json().current).toBeNull();
  expect((await sql`SELECT 1 FROM preparation_authority.general_lineups`.execute(server.db)).rows).toHaveLength(7);

  // Use the operator's isolated DB as the worker's restored copy. Only a
  // completed check of this exact save may be shown in the operator inbox.
  vi.mocked(transport.withOperations).mockImplementation(async(_address,_dir,action)=>action(first.db));
  const key=created.headers['x-lineup-stage-check'];
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  const checks=async()=>{
   const response=await a.get(inbox+'?checks=1');
   expect(response.statusCode,response.body).toBe(200);
   return response.json().checks;
  };
  await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at,next_at)
    VALUES(71001,1,now()+interval '1 hour',now()-interval '1 minute',now()+interval '30 minutes')`.execute(first.db);
  expect(await checks()).toEqual([]);
  const run=async(changed:boolean)=>{
   const now=new Date(Date.now()-1000).toISOString();
   const body=JSON.stringify({data:[{providerTeamId:'74002',name:'Beta',players:members.map((p,i)=>({
     providerPlayerId:i===0&&changed?'75999':p.providerPlayerId,name:'Synthetic '+i}))}],
     source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:'/tournaments/71001/rosters',
      fetchedAt:now,knownAt:null,payloadSha256:'c'.repeat(64),attempts:1,rateLimitRemaining:null}});
   const [receipt]=(await sql<{id:string}>`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
    VALUES(71001,1,'pandascore',${body},encode(sha256(convert_to(${body},'UTF8')),'hex'),${now}) RETURNING id::text`.execute(first.db)).rows;
   return first.db.transaction().execute(tx=>prepareTeam(tx,owner,{tournamentId:'71001',providerTeamId:'74002'},receipt!.id));
  };
  expect(await run(true)).toMatchObject({status:'review',reasons:['saved_five_changed']});
  expect(await checks()).toMatchObject([{stageCheck:key,status:'review',reasons:['saved_five_changed']}]);
  expect(await run(false)).toMatchObject({status:'ready',reasons:[]});
  expect(await checks()).toMatchObject([{stageCheck:key,tournamentId:'71001',providerTeamId:'74002',status:'ready',reasons:[]}]);
  expect((await a.get(inbox)).json()).not.toHaveProperty('checks');
  await sql`UPDATE preparation_authority.worker_results SET stage_check_receipt_id=receipt_id+1`.execute(first.db);
  expect(await checks()).toEqual([]);
  await sql`UPDATE preparation_authority.worker_results SET stage_check_receipt_id=receipt_id`.execute(first.db);
  await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(first.db);
  expect(await checks()).toEqual([]);
  await sql`UPDATE preparation_authority.worker_stages SET attempted_at=clock_timestamp(),next_at=now()+interval '3 minutes'`.execute(first.db);
  expect(await checks()).toEqual([]);
 }finally{
  vi.restoreAllMocks();
  for(const client of clients)await client.app.close();
  for(const db of databases)await db.close();
 }
},150000);
