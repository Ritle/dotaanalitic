import {randomUUID} from 'node:crypto';
import {expect,test,vi} from 'vitest';
import {sql} from '@dota/db';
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
 const app=await buildApp(config,{logger:false,catalogueProvider:fixture.provider,
   pandascoreFetch:async url=>Response.json(url.pathname.endsWith('/rosters')?syntheticRosters():syntheticSchedule())});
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
 }finally{
  vi.restoreAllMocks();
  for(const client of clients)await client.app.close();
  for(const db of databases)await db.close();
 }
},150000);
