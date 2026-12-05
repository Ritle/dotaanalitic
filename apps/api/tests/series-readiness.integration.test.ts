import {beforeAll,afterAll,test,expect} from 'vitest';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {GameRegistryRepository,IdentityRepository,sql} from '@dota/db';
import {SeriesForecastReadinessSchema} from '../../../packages/contracts/dist/series/forecast.js';
import {testDatabase} from '../../../tests/helpers/postgres';
import {publishTargetSchedule,syntheticTargetMatch} from '../../../tests/helpers/schedule-target';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,cookie:string,fetches=0;
beforeAll(async()=>{
 database=await testDatabase();const password=randomBytes(24).toString('hex');await new AuthService(database.db).provision('synthetic-series',password);
 await publishTargetSchedule(database.db,[syntheticTargetMatch({providerMatchId:'901',seriesBestOf:3}),syntheticTargetMatch({providerMatchId:'902',seriesBestOf:2}),syntheticTargetMatch({providerMatchId:'903',seriesBestOf:null})]);
 app=await buildApp(readConfig({DATABASE_URL:database.url}),{db:database.db,logger:false,pandascoreFetch:async()=>{fetches++;throw Error('unexpected_source_request');}});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-series',password}});
 const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');
},60000);
afterAll(async()=>{await app?.close();await database?.close();},30000);
const path=(id:string)=>'/api/v1/upcoming/'+id+'/series-forecast/readiness';
test('series gate is separate, authenticated and read-only; map readiness cannot issue series probability',async()=>{
 expect((await app.inject({url:path('901')})).statusCode).toBe(401);
 expect((await app.inject({url:path('901')+'?probability=0.7',headers:{cookie}})).statusCode).toBe(400);
 const result=await app.inject({url:path('901'),headers:{cookie}});expect(result.statusCode).toBe(200);
 expect(SeriesForecastReadinessSchema.parse(result.json())).toMatchObject({targetUnit:'series',bestOf:3,status:'unavailable',teamAWinProbability:null,modelVersion:null,reasons:['SERIES_MODEL_NOT_VALIDATED']});
 expect(fetches).toBe(0);
 for(const table of ['prediction_runs','upcoming_forecast_preparations','v1_schedule_targets'])expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
});
test('unknown format, BO2 and missing schedule never silently become BO3',async()=>{
 for(const [id,reason] of [['902','SERIES_FORMAT_UNSUPPORTED'],['903','SERIES_FORMAT_UNKNOWN'],['999','SERIES_SCHEDULE_UNAVAILABLE']]){
  const result=await app.inject({url:path(id!),headers:{cookie}});expect(result.statusCode).toBe(200);expect(result.json().reasons).toContain(reason);expect(result.json().teamAWinProbability).toBeNull();
 }
 expect(fetches).toBe(0);
});

test('known tournament games include isolated protocols without claiming local player history',async()=>{
 await sql`INSERT INTO tournament_map_inventory VALUES
   (71,74,9001,repeat('a',64),now()-interval '1 hour'),
   (71,74,9002,repeat('a',64),now()-interval '1 hour'),
   (71,75,9003,repeat('b',64),now()+interval '1 day')`.execute(database.db);
 await sql`INSERT INTO tournament_map_protocol_receipts(match_id,source_sha256) VALUES(9001,repeat('c',64))`.execute(database.db);
 const response=await app.inject({url:path('901'),headers:{cookie}});
 expect(response.statusCode).toBe(200);
 expect(response.json().tournamentCoverage).toEqual([{teamId:'74',observedAt:expect.any(String),expected:2,verified:1,loaded:0}]);
});

test('patch practice counts completed local pro maps for each canonical player',async()=>{
 const params='?teamA=1,2,3,4,5&teamB=6,7,8,9,10';
 const url=path('901').replace('/readiness','/patch-practice')+params;
 expect((await app.inject({url})).statusCode).toBe(401);
 expect((await app.inject({url:url.replace('9,10','9,1'),headers:{cookie}})).statusCode).toBe(400);
 expect((await app.inject({url,headers:{cookie}})).json()).toEqual({status:'unavailable',reason:'PATCH_UNKNOWN'});
 const now=Date.now(),releasedAt=new Date(now-86400000).toISOString();
 await sql`INSERT INTO patches(id,label,released_at) VALUES (710,'Synthetic practice',${releasedAt})`.execute(database.db);
 await sql`INSERT INTO players(id,nickname) SELECT id,'Synthetic practice' FROM generate_series(1,10) AS id`.execute(database.db);
 await new IdentityRepository(database.db).appendAccountEvidence({playerId:'1',externalAccountId:'101',
  provider:'opendota',status:'verified',eventAt:releasedAt,knownAt:releasedAt,fetchedAt:releasedAt,
  source:'synthetic',evidenceRef:'synthetic:practice-player'});
 await sql`INSERT INTO heroes(id,internal_name,localized_name) VALUES (710,'practice','Synthetic practice')`.execute(database.db);
 await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro)
  VALUES (710,now()-interval '2 hours',60,true,true),(711,now()-interval '1 hour',60,true,false),
  (712,now()-interval '10 seconds',3600,true,true),(713,now()-interval '40 seconds',10,true,true)`.execute(database.db);
 await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,source_account_id,hero_id)
  VALUES (710,0,'radiant',1,101,710),(711,0,'radiant',1,101,710),(712,0,'radiant',1,101,710),(713,0,'radiant',1,101,710)`.execute(database.db);
 await sql`INSERT INTO reviewed_map_patch VALUES
  (710,'Synthetic practice',1,repeat('a',64),now(),'test'),
  (713,'Future review',2,repeat('b',64),now()+interval '1 day','test')`.execute(database.db);
 const replay=(await app.inject({url,headers:{cookie}})).json();
 expect(replay).toMatchObject({status:'ready',basis:'replay',patchLabel:'Synthetic practice'});
 expect(replay.teamA[0]).toEqual({playerId:'1',knownPatchMaps:1,unknownPatchMaps:1});
 await new GameRegistryRepository(database.db).appendPatch({patchId:'710',releasedAt,
  coverageUntil:new Date(now-60000).toISOString(),eventAt:releasedAt,knownAt:releasedAt,fetchedAt:new Date(now).toISOString(),
  source:'synthetic',evidenceRef:'synthetic:practice-release',reviewState:'accepted'});
 const response=await app.inject({url,headers:{cookie}});
 expect(response.statusCode).toBe(200);
 const result=response.json();
 expect(result).toMatchObject({status:'ready',patchLabel:'Synthetic practice',fromAt:releasedAt});
 expect(result.teamA[0]).toEqual({playerId:'1',knownPatchMaps:1,unknownPatchMaps:1});
 expect(result.teamB[4]).toEqual({playerId:'10',knownPatchMaps:0,unknownPatchMaps:0});
 await sql`UPDATE reviewed_map_patch SET patch_label='Different synthetic version' WHERE match_id=710`.execute(database.db);
 const conflict=(await app.inject({url,headers:{cookie}})).json();
 expect(conflict.teamA[0]).toEqual({playerId:'1',knownPatchMaps:0,unknownPatchMaps:2});
 expect(fetches).toBe(0);
});
