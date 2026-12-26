import {randomBytes,randomUUID} from 'node:crypto';
import {afterAll,beforeAll,expect,test,vi} from 'vitest';
import {sql,IdentityProvisioner,IdentityProvisionError} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {syntheticCatalogue} from '../../../tests/helpers/roster-catalogue';
import {syntheticRosters,syntheticSchedule,scheduleToken} from '../../../tests/helpers/upcoming';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
import {RosterCatalogueService} from '../src/modules/upcoming/catalogue-service';
import {AccountFiveSchema,AccountFiveWriteSchema,AccountFiveRolesWriteSchema,type AccountFive} from '../src/modules/upcoming/account-five-contract';
import {AccountFiveConflict,readAccountFive,saveAccountFive,saveAccountFiveRoles,withAccountFiveAuthority} from '../src/modules/upcoming/account-five-store';
import * as accountStore from '../src/modules/upcoming/account-five-store';
import type {FastifyInstance} from 'fastify';
import type {RosterCataloguePrepared} from '@dota/contracts';
import {GeneralLineups} from '../src/modules/lineup-sync/general';
import {AccountRoleService} from '../src/modules/upcoming/account-role-service';
import {accountRoleFrequency} from '../src/modules/upcoming/account-role-contract';
import {syntheticRoleReport} from '../../../tests/helpers/account-role-report';
import * as sharedRoles from '../src/modules/upcoming/account-role-shared';
import {readAccountFivePreparation} from '../src/modules/upcoming/account-five-preparation';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,cookie:string,csrf:string,rosterSha:string;
const fixture=syntheticCatalogue(),scope={tournamentId:'71001',teamId:'74001'},base='/api/v1/upcoming/tournaments/71001/teams/74001/catalogue/';
const at=new Date().toISOString(),started=new Date(Date.now()-86400000).toISOString(),mapSha='b'.repeat(64);
const players=fixture.players.slice(0,5).map(p=>({accountId:String(p.account_id),name:p.name,profile:{source:'opendota' as const,fetchedAt:at,sha256:fixture.registry.source.payloadSha256}}));
const selection=(s=scope):Omit<AccountFive,'revision'|'recordedAt'>=>({tournamentId:s.tournamentId,providerTeamId:s.teamId,rosterSha256:rosterSha,
 map:{id:'910001',provider:'opendota',side:'radiant',teamId:'71',startedAt:started,fetchedAt:at,sha256:mapSha},players,basis:'owner_selected_map_participants'});
const input=(revision=0)=>({requestId:randomUUID(),expectedRevision:revision,rosterSha256:rosterSha,mapId:'910001',side:'radiant' as const,mapSha256:mapSha,confirmedByOwner:true as const});
const headers=()=>({cookie,origin:'http://localhost:5173','x-csrf-token':csrf});
const post=(action:string,payload:unknown)=>app.inject({method:'POST',url:base+action,headers:headers(),payload});
beforeAll(async()=>{
 database=await testDatabase();const password=randomBytes(24).toString('base64url');
 await new AuthService(database.db).provision('synthetic-account-five',password);
 app=await buildApp(readConfig({DATABASE_URL:database.url,PANDASCORE_API_TOKEN:scheduleToken}),{
  db:database.db,logger:false,catalogueProvider:fixture.provider,
  pandascoreFetch:async url=>Response.json(url.pathname.endsWith('/rosters')?syntheticRosters():syntheticSchedule())});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-account-five',password}});
 const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');csrf=login.json().csrfToken;
 for(const url of ['/api/v1/upcoming/refresh','/api/v1/upcoming/tournaments/71001/refresh'])expect((await app.inject({method:'POST',url,headers:headers(),payload:{}})).statusCode).toBe(200);
 rosterSha=(await app.inject({url:'/api/v1/upcoming/70001/catalogue',headers:{cookie}})).json().rosterSha256;
},90000);
afterAll(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();await app?.close();await database?.close();},30000);

test('role suggestions require owner and current revision; concurrent changes discard results without writes',async()=>{
 const scoped={tournamentId:'99981',teamId:'74001'},saved=await saveAccountFive(database.db,scoped,input(),selection(scoped));
 const url='/api/v1/upcoming/tournaments/99981/teams/74001/catalogue/account-role-suggestions';
 const before=(await sql`SELECT * FROM preparation_authority.account_five_selections ORDER BY tournament_id,provider_team_id,revision`.execute(database.db)).rows;
 expect((await app.inject({method:'POST',url,payload:{revision:1}})).statusCode).not.toBe(200);
 expect((await app.inject({method:'POST',url,headers:headers(),payload:{revision:2}})).statusCode).toBe(409);
 const source=vi.spyOn(AccountRoleService.prototype,'report').mockImplementation(async current=>accountRoleFrequency(current.players.map(p=>p.accountId),current.revision,[],new Date().toISOString(),0));
 try{
  expect((await app.inject({method:'POST',url,headers:headers(),payload:{revision:1}})).json()).toMatchObject({revision:1,status:'unavailable'});
  expect(source).not.toHaveBeenCalled(); // Shared worker installed: pending data must not start another PC-local collection.
  const reading=vi.spyOn(accountStore,'readAccountFive').mockResolvedValueOnce(saved).mockResolvedValueOnce({...saved,revision:2});
  try{expect((await app.inject({method:'POST',url,headers:headers(),payload:{revision:1}})).statusCode).toBe(409);}finally{reading.mockRestore();}
 }finally{source.mockRestore();}
 expect((await sql`SELECT * FROM preparation_authority.account_five_selections ORDER BY tournament_id,provider_team_id,revision`.execute(database.db)).rows).toEqual(before);
});

test('immutable account selections support CAS, concurrent writers, exact replay and stage isolation',async()=>{
 const scoped={tournamentId:'99991',teamId:'74001'},body=input(),snapshot=selection(scoped);
 expect(await readAccountFive(database.db,scoped)).toBeNull();
 const first=await saveAccountFive(database.db,scoped,body,snapshot);
 expect(first.revision).toBe(1);
 expect(await saveAccountFive(database.db,scoped,body,snapshot)).toEqual(first);
 await expect(saveAccountFive(database.db,scoped,{...body,mapSha256:'c'.repeat(64)},snapshot)).rejects.toBeInstanceOf(AccountFiveConflict);
 await expect(saveAccountFive(database.db,scoped,input(),snapshot)).rejects.toBeInstanceOf(AccountFiveConflict);
 const writes=await Promise.allSettled([saveAccountFive(database.db,scoped,input(1),snapshot),saveAccountFive(database.db,scoped,input(1),snapshot)]);
 expect(writes.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect(writes.filter(r=>r.status==='rejected')).toHaveLength(1);
 expect((await readAccountFive(database.db,scoped))?.revision).toBe(2);
 expect(await saveAccountFive(database.db,scoped,body,snapshot)).toEqual(first);
 expect(await readAccountFive(database.db,{...scoped,tournamentId:'99992'})).toBeNull();
 await expect(saveAccountFive(database.db,{...scoped,tournamentId:'99992'},body,selection({...scoped,tournamentId:'99992'}))).rejects.toBeInstanceOf(AccountFiveConflict);
 for(const statement of ['UPDATE preparation_authority.account_five_selections SET revision=3','DELETE FROM preparation_authority.account_five_selections','TRUNCATE preparation_authority.account_five_selections'])
  await expect(sql.raw(statement).execute(database.db)).rejects.toThrow();
});

test('strict contracts reject duplicate or injected identities and invalid revision bounds',()=>{
 const saved={...selection(),revision:1,recordedAt:at};
 expect(AccountFiveSchema.safeParse({...saved,players:[...players.slice(0,4),players[0]]}).success).toBe(false);
 expect(AccountFiveSchema.safeParse({...saved,players:players.map(p=>({...p,providerPlayerId:'52541'}))}).success).toBe(false);
 expect(AccountFiveWriteSchema.safeParse({...input(),expectedRevision:2147483647}).success).toBe(false);
 expect(AccountFiveWriteSchema.safeParse({...input(),players:['435460860']}).success).toBe(false);
});

test('HTTP save and resolve use five numeric participants, preserve provider links and reject changed evidence',async()=>{
 const five={map:{status:'ready',mapId:'910001',startedAt:started,source:{provider:'opendota',fetchedAt:at,payloadSha256:mapSha},
  sides:[{side:'radiant',externalTeamId:'71',name:'Synthetic Alpha',players:players.map(p=>({...p,heroId:'1',persona:null}))}]},side:'radiant',count:3,teamIds:['71'],leagueIds:['1'],checkedAt:at,labels:[]};
 const prepare=vi.spyOn(RosterCatalogueService.prototype,'prepareTournamentTeam').mockResolvedValue({rosterSha256:rosterSha,recentFives:[five]} as unknown as RosterCataloguePrepared['teams'][number]);
 try{
  const body=input();
  expect((await app.inject({method:'POST',url:base+'select-account-five',headers:{...headers(),'x-csrf-token':''},payload:body})).statusCode).toBe(403);
  expect((await post('select-account-five',{...body,providerPlayerId:'52541'})).statusCode).toBe(400);
  for(const changed of [{mapId:'910002'},{side:'dire'},{mapSha256:'c'.repeat(64)},{rosterSha256:'d'.repeat(64)}])
   expect((await post('select-account-five',{...body,...changed})).statusCode).toBe(409);
  const saved=await post('select-account-five',body);expect(saved.statusCode,saved.body).toBe(200);
  expect(saved.json().current.players.map((p:{accountId:string})=>p.accountId)).toEqual(players.map(p=>p.accountId));
  expect((await post('account-five',{})).json()).toEqual(saved.json());
  prepare.mockRejectedValueOnce(Error('source offline after save'));
  const count=fixture.calls.length;
  expect((await post('select-account-five',body)).json()).toEqual(saved.json());
  expect(fixture.calls).toHaveLength(count); // Replay cannot request a new source.
  const stalePlan=vi.spyOn(IdentityProvisioner.prototype,'apply').mockRejectedValueOnce(new IdentityProvisionError('identity_plan_stale'));
  const resolved=await post('resolve-account-five',{revision:1});stalePlan.mockRestore();expect(resolved.statusCode,resolved.body).toBe(200);
  expect(new Set(resolved.json().players.map((p:{playerId:string})=>p.playerId)).size).toBe(5);
  expect(resolved.json().players.map((p:{accountId:string})=>p.accountId)).toEqual(players.map(p=>p.accountId));
  expect((await post('resolve-account-five',{revision:2})).statusCode).toBe(409);
  const roles=players.map((p,i)=>({accountId:p.accountId,rolePos:i+1}));
  const report=syntheticRoleReport(players.map(p=>p.accountId)),accounts=JSON.stringify(players.map(p=>p.accountId).sort());
  const reportText=JSON.stringify(report);
  const ownerBefore=await readAccountFive(database.db,scope),callsBefore=fixture.calls.length;
  // Missing/stale estimates must not provision identities or fall back to another source.
  expect((await post('resolve-account-five',{revision:1,automaticRoles:true})).statusCode).toBe(503);
  expect(fixture.calls).toHaveLength(callsBefore);
  await sql`INSERT INTO preparation_authority.account_role_jobs(accounts,report_text,report_sha256,checked_at,expires_at)
   VALUES(${accounts}::jsonb,${reportText},encode(sha256(convert_to(${reportText},'UTF8')),'hex'),${report.checkedAt},${report.checkedAt}::timestamptz+interval '1 hour')`.execute(database.db);
  const automatic=await post('resolve-account-five',{revision:1,automaticRoles:true});
  expect(automatic.statusCode,automatic.body).toBe(200);
  expect(automatic.json()).toMatchObject({revision:1,roles,automaticRoleReport:report});
  expect(await readAccountFive(database.db,scope)).toEqual(ownerBefore);
  expect((await post('resolve-account-five',{revision:1})).json().roles).toBeUndefined();
  const changing=vi.spyOn(sharedRoles,'readSharedAccountRoles').mockResolvedValueOnce(report).mockResolvedValueOnce({...report,reason:'shared_stale',status:'unavailable'});
  try{expect((await post('resolve-account-five',{revision:1,automaticRoles:true})).statusCode).toBe(409);}finally{changing.mockRestore();}
  const stale=syntheticRoleReport(players.map(p=>p.accountId),1,new Date(Date.now()-7200000).toISOString()),staleText=JSON.stringify(stale);
  await sql`UPDATE preparation_authority.account_role_jobs SET report_text=${staleText},report_sha256=encode(sha256(convert_to(${staleText},'UTF8')),'hex'),
   checked_at=${stale.checkedAt},expires_at=${stale.checkedAt}::timestamptz+interval '1 hour' WHERE accounts=${accounts}::jsonb`.execute(database.db);
  expect((await post('resolve-account-five',{revision:1,automaticRoles:true})).statusCode).toBe(503);
  expect(await readAccountFive(database.db,scope)).toEqual(ownerBefore);
  const roleRequest={requestId:randomUUID(),expectedRevision:1,roles,confirmedByOwner:true};
  expect(AccountFiveRolesWriteSchema.safeParse({...roleRequest,roles:roles.map(p=>({...p,rolePos:1}))}).success).toBe(false);
  expect((await post('account-five-roles',{...roleRequest,roles:roles.map((p,i)=>i===0?{...p,accountId:'1999'}:p)})).statusCode).toBe(409);
  const roleSave=await post('account-five-roles',roleRequest);expect(roleSave.statusCode,roleSave.body).toBe(200);
  expect(roleSave.json().current).toMatchObject({revision:2,roles});
  expect((await post('account-five-roles',roleRequest)).json()).toEqual(roleSave.json());
  expect((await post('account-five-roles',{...roleRequest,requestId:randomUUID()})).statusCode).toBe(409);
  expect((await post('resolve-account-five',{revision:1})).statusCode).toBe(409);
  expect((await post('resolve-account-five',{revision:2})).json()).toMatchObject({revision:2,roles});
  const ownerResolved=await post('resolve-account-five',{revision:2,automaticRoles:true});
  expect(ownerResolved.statusCode,ownerResolved.body).toBe(200);
  expect(ownerResolved.json()).toMatchObject({revision:2,roles});
  expect(ownerResolved.json().automaticRoleReport).toBeUndefined(); // Owner decision wins even over expired shared estimates.
  expect((await post('account-five',{})).json()).toEqual(roleSave.json());
  for(const table of ['provider_player_links','expected_roster_catalogue_bindings','owner_lineup_templates'])
   expect((await sql.raw('SELECT * FROM '+table).execute(database.db)).rows).toHaveLength(0);
 }finally{prepare.mockRestore();}
});

test('updating the same numeric five retains roles; a replacement requires new roles',async()=>{
 const scoped={tournamentId:'99993',teamId:'74001'},snapshot=selection(scoped);
 await saveAccountFive(database.db,scoped,input(),snapshot);
 const roles=players.map((p,i)=>({accountId:p.accountId,rolePos:i+1}));
 await saveAccountFiveRoles(database.db,scoped,{requestId:randomUUID(),expectedRevision:1,roles,confirmedByOwner:true});
 expect((await saveAccountFive(database.db,scoped,input(2),{...snapshot,players:[...snapshot.players].reverse()})).roles).toEqual(roles);
 const next={...snapshot,map:{...snapshot.map,id:'910002'},players:snapshot.players.map((p,i)=>i===0?{...p,accountId:'1999'}:p)};
 expect((await saveAccountFive(database.db,scoped,{...input(3),mapId:'910002'},next)).roles).toBeUndefined();
});

test('provision retries are bounded and real identity conflicts never retry',async()=>{
 const beta={tournamentId:scope.tournamentId,teamId:'74002'},betaPlayers=fixture.players.slice(6,11).map(p=>({...players[0]!,accountId:String(p.account_id),name:p.name}));
 await saveAccountFive(database.db,beta,input(),{...selection(beta),players:betaPlayers});
 for(const [code,calls] of [['identity_provision_conflict',1],['identity_plan_stale',3]] as const){
  const apply=vi.spyOn(IdentityProvisioner.prototype,'apply').mockRejectedValue(new IdentityProvisionError(code));
  try{
   const response=await app.inject({method:'POST',url:'/api/v1/upcoming/tournaments/71001/teams/74002/catalogue/resolve-account-five',headers:headers(),payload:{revision:1}});
   expect(response.statusCode).toBe(409);expect(apply).toHaveBeenCalledTimes(calls);
  }finally{apply.mockRestore();}
 }
 expect((await readAccountFive(database.db,beta))?.revision).toBe(1);
});

test('missing shared authority never falls back to local storage outside tests',async()=>{
 const action=vi.fn();vi.stubEnv('VITEST','');vi.stubEnv('NODE_ENV','production');vi.stubEnv('RESEARCH_DATABASE_URL','');
 try{await expect(withAccountFiveAuthority(database.db,action)).rejects.toThrow('account_five_authority_not_configured');expect(action).not.toHaveBeenCalled();}
 finally{vi.unstubAllEnvs();}
});

test('history read requires owner, CSRF and current revision and never changes the selection',async()=>{
 const current=await readAccountFive(database.db,scope);expect(current).not.toBeNull();
 const before=(await sql`SELECT * FROM preparation_authority.account_five_selections ORDER BY tournament_id,provider_team_id,revision`.execute(database.db)).rows;
 const anonymous=await app.inject({method:'POST',url:base+'account-five-history',payload:{revision:current!.revision}});
 expect(anonymous.statusCode).toBe(401);
 expect((await app.inject({method:'POST',url:base+'account-five-history',headers:{cookie,origin:'http://localhost:5173'},payload:{revision:current!.revision}})).statusCode).toBe(403);
 expect((await post('account-five-history',{})).statusCode).toBe(400);
 expect((await post('account-five-history',{revision:current!.revision+1})).statusCode).toBe(409);
 const response=await post('account-five-history',{revision:current!.revision});
 expect(response.statusCode,response.body).toBe(200);
 expect(response.json()).toMatchObject({revision:current!.revision,archive:{status:'not_configured',exactFiveMaps:null}});
 const reading=vi.spyOn(accountStore,'readAccountFive')
  .mockResolvedValueOnce(current!).mockResolvedValueOnce({...current!,revision:current!.revision+1});
 try{expect((await post('account-five-history',{revision:current!.revision})).statusCode).toBe(409);}
 finally{reading.mockRestore();}
 expect((await sql`SELECT * FROM preparation_authority.account_five_selections ORDER BY tournament_id,provider_team_id,revision`.execute(database.db)).rows).toEqual(before);
});

test('inbox uses current account revision and fresh limited snapshots without rewriting worker results',async()=>{
 const scoped={tournamentId:'98991',teamId:'98992'},db=database.db;
 const snapshot=selection(scoped),first=await saveAccountFive(db,scoped,input(),snapshot);
 const fetched=new Date().toISOString();
 const body=JSON.stringify({data:[{providerTeamId:scoped.teamId,name:'Synthetic',players:[]}],source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:'/tournaments/'+scoped.tournamentId+'/rosters',fetchedAt:fetched,knownAt:null,payloadSha256:rosterSha,attempts:1,rateLimitRemaining:null}});
 await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at)
  VALUES(${scoped.tournamentId},1,now()+interval '1 hour',now()-interval '1 minute')`.execute(db);
 const receipt=(await sql<{id:string}>`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
  VALUES(${scoped.tournamentId},1,'pandascore',${body},encode(sha256(convert_to(${body},'UTF8')),'hex'),${fetched}) RETURNING id`.execute(db)).rows[0]!;
 await sql`INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons)
  VALUES(${scoped.tournamentId},${receipt.id},${scoped.teamId},'review',ARRAY['account_link_missing'])`.execute(db);
 const read=async()=>new GeneralLineups(fn=>fn(db)).pendingTeams();
 expect((await read())[0]).toMatchObject({status:'review',reasons:['roles_missing'],changed:false,stageCheck:null});
 const cached=syntheticRoleReport(players.map(p=>p.accountId),first.revision,new Date().toISOString()),text=JSON.stringify(cached),accounts=JSON.stringify(players.map(p=>p.accountId).sort());
 await sql`INSERT INTO preparation_authority.account_role_jobs(accounts,report_text,report_sha256,checked_at,expires_at)
  VALUES(${accounts}::jsonb,${text},encode(sha256(convert_to(${text},'UTF8')),'hex'),${cached.checkedAt},${cached.checkedAt}::timestamptz+interval '1 hour')
  ON CONFLICT(accounts) DO UPDATE SET report_text=excluded.report_text,report_sha256=excluded.report_sha256,checked_at=excluded.checked_at,expires_at=excluded.expires_at`.execute(db);
 expect((await read())[0]).toMatchObject({status:'ready',reasons:[],accountPreparation:{basis:'statistical',revision:1,report:cached}});
 expect(await readAccountFive(db,scoped)).toEqual(first);
 const beforeProvider=fixture.calls.length;
 // inbox does not resolve profiles or write the owner's choice.
 const upcoming={tournaments:async()=>[{id:scoped.tournamentId,label:'Synthetic event',opponents:[{providerTeamId:scoped.teamId,name:'Synthetic'}]}]};
 const inboxService=new RosterCatalogueService(db,upcoming as never,fixture.provider,undefined,undefined,undefined,new GeneralLineups(fn=>fn(db)));
 const inbox=await inboxService.inbox((await sql<{id:string}>`SELECT id FROM app_users LIMIT 1`.execute(db)).rows[0]!.id);
 expect(inbox.issues).toHaveLength(0);expect(inbox.automaticReady).toHaveLength(1);
 expect(inbox.automaticReady![0]!.preparation.basis).toBe('statistical');expect(fixture.calls).toHaveLength(beforeProvider);
 const changing=vi.spyOn(accountStore,'readAccountFive').mockResolvedValueOnce(first).mockResolvedValueOnce({...first,revision:2});
 try{expect(await readAccountFivePreparation(db,scoped)).toMatchObject({status:'review',basis:null,reasons:['account_five_changed']});}
 finally{changing.mockRestore();}
 const stale=syntheticRoleReport(players.map(p=>p.accountId),first.revision,new Date(Date.now()-7200000).toISOString()),staleText=JSON.stringify(stale);
 await sql`UPDATE preparation_authority.account_role_jobs SET report_text=${staleText},report_sha256=encode(sha256(convert_to(${staleText},'UTF8')),'hex'),
  checked_at=${stale.checkedAt},expires_at=${stale.checkedAt}::timestamptz+interval '1 hour' WHERE accounts=${accounts}::jsonb`.execute(db);
 expect((await read())[0]).toMatchObject({status:'review',reasons:['roles_missing']});
 await saveAccountFiveRoles(db,scoped,{requestId:randomUUID(),expectedRevision:first.revision,confirmedByOwner:true,roles:players.map((p,i)=>({accountId:p.accountId,rolePos:i+1}))});
 expect((await read())[0]).toMatchObject({status:'ready',reasons:[],changed:false,stageCheck:null,accountPreparation:{basis:'owner'}});
 const other={tournamentId:scoped.tournamentId,teamId:'98993'};
 await saveAccountFive(db,other,input(),selection(other));
 expect((await read())[0]).toMatchObject({status:'review',reasons:['entrant_overlap']});
 expect((await sql`SELECT status,reasons FROM preparation_authority.worker_results WHERE stage=${scoped.tournamentId}`.execute(db)).rows[0]).toEqual({status:'review',reasons:['account_link_missing']});
});

test('tournament preparation displays the same numeric readiness without local provider-name bindings',async()=>{
 const db=database.db,current=await readAccountFive(db,scope);expect(current?.roles).toHaveLength(5);
 const roster=await app.inject({url:'/api/v1/upcoming/tournaments/71001',headers:{cookie}});
 const snapshot=roster.json().snapshot,body=JSON.stringify(snapshot);
 await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at)
  VALUES(${scope.tournamentId},1,now()+interval '1 hour',now()-interval '1 minute')`.execute(db);
 await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
  VALUES(${scope.tournamentId},1,'pandascore',${body},encode(sha256(convert_to(${body},'UTF8')),'hex'),${snapshot.source.fetchedAt})`.execute(db);
 const before=fixture.calls.length;
 const result=await post('prepare',{});expect(result.statusCode,result.body).toBe(200);
 expect(result.json()).toMatchObject({status:'ready',binding:null,players:[],accountPreparation:{status:'ready',basis:'owner',revision:current!.revision,roles:current!.roles}});
 expect(fixture.calls).toHaveLength(before);expect(await readAccountFive(db,scope)).toEqual(current);
 const read=vi.spyOn(accountStore,'readAccountFive').mockResolvedValue({...current!,roles:undefined});
 const report=syntheticRoleReport(current!.players.map(p=>p.accountId),current!.revision,new Date().toISOString());
 const roles=vi.spyOn(sharedRoles,'readSharedAccountRoles').mockResolvedValue(report);
 try{
  const response=await post('prepare',{});expect(response.statusCode,response.body).toBe(200);
  expect(response.json()).toMatchObject({status:'ready',binding:null,accountPreparation:{basis:'statistical',report}});
 }finally{read.mockRestore();roles.mockRestore();}
 expect(await readAccountFive(db,scope)).toEqual(current);
});
