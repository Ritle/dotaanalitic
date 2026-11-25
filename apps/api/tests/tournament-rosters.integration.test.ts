import {randomBytes,randomUUID} from 'node:crypto';
import {beforeAll,afterAll,test,expect} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../tests/helpers/upcoming';
import {syntheticCatalogue} from '../../../tests/helpers/roster-catalogue';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,cookie:string,csrf:string,rosterSha:string;
const fixture=syntheticCatalogue(),route='/api/v1/upcoming/70001/catalogue';
const headers=()=>({cookie,origin:'http://localhost:5173','x-csrf-token':csrf});
const post=(suffix:string,payload:unknown)=>app.inject({method:'POST',url:route+'/'+suffix,headers:headers(),payload});
const input=()=>({requestId:randomUUID(),providerTeamId:'74001',teamId:'71',expectedRevision:0,rosterSha256:rosterSha,
 registrySha256:fixture.registry.source.payloadSha256,players:Array.from({length:5},(_,i)=>({providerPlayerId:String(75001+i),accountId:String(1001+i)})),confirmedByOwner:true});
beforeAll(async()=>{
 database=await testDatabase();const password=randomBytes(24).toString('base64url');await new AuthService(database.db).provision('synthetic-bridge',password);
 app=await buildApp(readConfig({DATABASE_URL:database.url,PANDASCORE_API_TOKEN:scheduleToken}),{db:database.db,logger:false,catalogueProvider:async (key,query)=>{return fixture.provider(key,query);},
  pandascoreFetch:async url=>{if(!url.pathname.endsWith('/rosters'))return Response.json(syntheticSchedule());const r=syntheticRosters();r.rosters.forEach((t,i)=>t.players.forEach((p,j)=>{p.name=fixture.players[i*6+j]!.name;}));return Response.json(r);}});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-bridge',password}});
 const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');csrf=login.json().csrfToken;
 for(const url of ['/api/v1/upcoming/refresh','/api/v1/upcoming/tournaments/71001/refresh'])expect((await app.inject({method:'POST',url,headers:headers(),payload:{}})).statusCode).toBe(200);
 rosterSha=(await app.inject({url:route,headers:{cookie}})).json().rosterSha256;
},30000);
afterAll(async()=>{await app?.close();await database?.close();},30000);
test('prepares tournament entrants before their pairing and never guesses the five from a nickname or shared registration',async()=>{
 expect((await post('apply',input())).statusCode).toBe(200);
 const call=(id:string,action='prepare',payload:unknown={})=>app.inject({method:'POST',url:`/api/v1/upcoming/tournaments/71001/teams/${id}/catalogue/${action}`,headers:headers(),payload});
 const original=(await sql<{payload:{data:{providerTeamId:string;players:{providerPlayerId:string;name:string}[]}[]}}>`SELECT payload FROM upcoming_source_cache WHERE cache_key='tournament:71001'`.execute(database.db)).rows[0]!.payload;
 const first=original.data[0]!,newTeam={...first,providerTeamId:'74113',players:first.players.slice(0,5)};
 const write=async(data:typeof original.data)=>sql`UPDATE upcoming_source_cache SET payload=${JSON.stringify({...original,data})}::jsonb WHERE cache_key='tournament:71001'`.execute(database.db);
 try{
  expect((await app.inject({url:'/api/v1/upcoming/tournaments',headers:{cookie}})).json()).toContainEqual(expect.objectContaining({id:'71001',label:expect.stringContaining('финал')}));
  await write([...original.data,newTeam]);
  expect((await call('74113')).json()).toMatchObject({status:'review',binding:null});
  expect((await call('74113','apply',input())).statusCode).toBe(400);
  expect((await call('74002')).json()).toMatchObject({status:'review',binding:null});
  await write([original.data[1]!,newTeam]);const count=fixture.calls.length;
  const auto=await call('74113');expect(auto.statusCode,auto.body).toBe(200);
  expect(auto.json()).toMatchObject({status:'ready',binding:{usable:true,revision:1,source:{selectionBasis:'previously_verified_player_links'}}});
  expect((await call('74113')).json().revision).toBe(1);expect(fixture.calls).toHaveLength(count);
  await write([{...newTeam,players:newTeam.players.slice(0,4)}]);
  expect((await call('74113')).json()).toMatchObject({status:'incomplete',binding:{usable:false}});
  expect((await call('999999')).statusCode).toBe(400);
 }finally{await write(original.data);}
});
