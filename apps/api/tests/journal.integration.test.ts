import {randomBytes,randomUUID} from 'node:crypto';
import {beforeEach,afterEach,expect,test,vi} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {V1JournalViewSchema,V1JournalHistorySchema} from '@dota/contracts';
import {V1JournalFeedSchema} from '../../../packages/contracts/dist/journal/feed.js';
import {readV1JournalFeed} from '../../../packages/db/dist/journal/feed.js';
import {SeriesJournalEntrySchema,SeriesJournalFeedSchema,SeriesJournalHistorySchema} from '../../../packages/contracts/dist/series/journal.js';
import {SeriesJournalRepository} from '../../../packages/db/dist/journal/series.js';
import {publishTargetSchedule,syntheticTargetMatch} from '../../../tests/helpers/schedule-target.js';
import {ScenarioRepository,V1RuntimeRepository,V1JournalRepository,V1JournalService,sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {seedPredictionScenario} from '../../../tests/helpers/predictions.js';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {AuthService} from '../src/modules/auth/service.js';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,cookie:string,csrf:string,owner:string,scenarioId:string;
const base='/api/v1/forecast-journal',body=()=>({requestId:randomUUID(),filters:{}});
const headers=()=>({cookie,origin:'http://localhost:5173','x-csrf-token':csrf});
const post=(payload:unknown=body())=>app.inject({method:'POST',url:base,headers:headers(),payload});
const get=(url=base)=>app.inject({url,headers:{cookie}});
test('BO3 attempts share one journal row, retain the original retry and stay separate from map forecasts',async()=>{
  const series=base+'/series', id='9007199254742999';
  const match=syntheticTargetMatch({providerMatchId:id,eventSeries:{providerEventSeriesId:'8',name:'Synthetic edition'}});
  const path='/api/v1/upcoming/'+id+'/series-forecast';
  const request={requestId:randomUUID(),baseRevision:0};
  const record=(payload:object)=>app.inject({method:'POST',url:path+'/attempts',headers:headers(),payload});
  expect((await app.inject({url:series})).statusCode).toBe(401);
  expect((await app.inject({url:series+'/'+id})).statusCode).toBe(401);
  await publishTargetSchedule(database.db,[match]);
  await new V1RuntimeRepository(database.db).create(owner,{requestId:randomUUID(),scenarioId,expectedRevision:1,
    purpose:'what_if_single_map',targetScope:null});
  expect((await get(path+'/readiness')).statusCode).toBe(200);
  expect((await get(series)).json()).toEqual({items:[],nextCursor:null});
  expect((await record({...request,teamAWinProbability:0.8})).statusCode).toBe(400);
  expect((await app.inject({method:'POST',url:path+'/attempts',headers:{cookie,origin:'http://localhost:5173'},payload:request})).statusCode).toBe(403);
  const [one,duplicate]=await Promise.all([record(request),record({...request,requestId:randomUUID()})]);
  expect(one.statusCode).toBe(200);
  const first=SeriesJournalEntrySchema.parse(one.json());
  expect(duplicate.json()).toEqual(first);
  expect(first).toMatchObject({revision:1,countsInMetrics:false,snapshot:{providerMatchId:id,teamAWinProbability:null,bestOf:3,
    reasons:['SERIES_MODEL_NOT_VALIDATED'],teamA:{providerTeamId:'74'}}});
  await publishTargetSchedule(database.db,[{...match,opponents:[...match.opponents].reverse()}]);
  expect((await record({requestId:randomUUID(),baseRevision:1})).json()).toEqual(first);
  const changed={...match,scheduledAt:new Date(Date.parse(match.scheduledAt!)+60000).toISOString(),opponents:[...match.opponents].reverse()};
  await publishTargetSchedule(database.db,[changed]);
  expect((await record({...request,requestId:randomUUID()})).statusCode).toBe(409);
  const second=SeriesJournalEntrySchema.parse((await record({requestId:randomUUID(),baseRevision:1})).json());
  expect(second).toMatchObject({revision:2,snapshot:{scheduledAt:changed.scheduledAt,teamA:{providerTeamId:'74'}}});
  expect((await record(request)).json()).toEqual(first);
  expect((await record({...request,baseRevision:2})).statusCode).toBe(409);
  const page=await get(series);
  expect(page.headers['cache-control']).toBe('no-store');
  expect(SeriesJournalFeedSchema.parse(page.json()).items).toEqual([second]);
  expect(SeriesJournalHistorySchema.parse((await get(series+'/'+id)).json()).items).toEqual([second,first]);
  expect((await get(series+'/'+id+'?asOf='+first.id)).json().items).toEqual([first]);
  expect((await get(series+'?ownerId='+owner)).statusCode).toBe(400);
  const journal=new SeriesJournalRepository(database.db),foreign=randomUUID();
  expect((await journal.list(foreign)).items).toEqual([]);
  expect((await journal.history(foreign,id)).items).toEqual([]);
  expect((await get(base+'/current')).json().items).toHaveLength(1);
  await expect(sql`UPDATE series_journal_revisions SET revision=3 WHERE id=${first.id}`.execute(database.db)).rejects.toThrow('Immutable');
  await publishTargetSchedule(database.db,[{...changed,opponents:[changed.opponents[0]!,{providerTeamId:'888',name:'Replacement'}]}]);
  expect((await record({requestId:randomUUID(),baseRevision:2})).json().error.code).toBe('TARGET_CHANGED');
  await publishTargetSchedule(database.db,[{...changed,seriesBestOf:2}]);
  expect((await record({requestId:randomUUID(),baseRevision:2})).statusCode).toBe(409);
  expect((await record(request)).json()).toEqual(first);
  await sql`UPDATE app_users SET account_role='user' WHERE id=${owner}::uuid`.execute(database.db);
  expect((await record(request)).statusCode).toBe(403);
});
test('series pagination stays on its initial revisions when another attempt commits between pages',async()=>{
  const match=syntheticTargetMatch({providerMatchId:'101',eventSeries:{providerEventSeriesId:'8',name:'Synthetic edition'}});
  const journal=new SeriesJournalRepository(database.db);
  await publishTargetSchedule(database.db,[match]);
  const first=await journal.record(owner,'101',{requestId:randomUUID(),baseRevision:0});
  // Additional synthetic schedules have the same display fields. Give each its own target and SHA.
  await sql`WITH samples AS (
    SELECT n,jsonb_set(${JSON.stringify(first.snapshot)}::jsonb,'{providerMatchId}',to_jsonb(n::text))::text AS bytes
    FROM generate_series(102,151) n)
    INSERT INTO series_journal_revisions(owner_user_id,provider_match_id,revision,snapshot_text,snapshot_sha256)
    SELECT ${owner}::uuid,n,1,bytes,encode(sha256(convert_to(bytes,'UTF8')),'hex') FROM samples ORDER BY n`.execute(database.db);
  const page=SeriesJournalFeedSchema.parse((await get(base+'/series')).json());
  expect(page.items).toHaveLength(50);
  await publishTargetSchedule(database.db,[{...match,scheduledAt:new Date(Date.parse(match.scheduledAt!)+60000).toISOString()}]);
  await journal.record(owner,'101',{requestId:randomUUID(),baseRevision:1});
  const last=SeriesJournalFeedSchema.parse((await get(base+'/series?'+new URLSearchParams(page.nextCursor!).toString())).json());
  expect(last).toEqual({items:[first],nextCursor:null});
  expect((await journal.list(owner)).items[0]).toMatchObject({revision:2,snapshot:{providerMatchId:'101'}});
  await expect(sql`INSERT INTO series_journal_revisions(owner_user_id,provider_match_id,revision,snapshot_text,snapshot_sha256)
    SELECT owner_user_id,provider_match_id,3,snapshot_text,repeat('0',64) FROM series_journal_revisions WHERE id=${first.id}`.execute(database.db)).rejects.toThrow();
  const forged=JSON.stringify({...first.snapshot,status:'done',teamAWinProbability:0.8,teamBWinProbability:0.2});
  await expect(sql`INSERT INTO series_journal_revisions(owner_user_id,provider_match_id,revision,snapshot_text,snapshot_sha256)
    VALUES(${owner}::uuid,101,3,${forged},encode(sha256(convert_to(${forged},'UTF8')),'hex'))`.execute(database.db)).rejects.toThrow();
});
test('current journal immediately reads saved attempts without a report or writes and isolates owners',async()=>{
  const path=base+'/current';
  expect((await app.inject({url:path})).statusCode).toBe(401);
  expect(V1JournalFeedSchema.parse((await get(path)).json()).items).toEqual([]);
  const old=V1JournalViewSchema.parse((await post()).json());
  const request={requestId:randomUUID(),scenarioId,expectedRevision:1,purpose:'what_if_single_map',targetScope:null};
  const runtime=new V1RuntimeRepository(database.db),prediction=await runtime.create(owner,request);
  await runtime.create(owner,request);
  const response=await get(path);expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
  const feed=V1JournalFeedSchema.parse(response.json());expect(feed.items).toHaveLength(1);
  expect(feed.items[0]).toMatchObject({predictionId:prediction.id,probability:null,status:'unavailable',actualWinner:null});
  expect(response.body).not.toMatch(/ownerId|barrels|password|snapshot_text|sourceEvidence/);
  expect((await get(base+'/'+old.requestId)).json()).toEqual(old);
  const foreign={id:randomUUID()};
  expect((await readV1JournalFeed(database.db,foreign.id)).items).toHaveLength(0);
  expect(V1JournalFeedSchema.parse((await get(path)).json()).items).toHaveLength(1);
  expect((await sql`SELECT 1 FROM v1_journal_reports`.execute(database.db)).rows).toHaveLength(1);
  expect((await sql`SELECT 1 FROM v1_forecast_outcome_revisions`.execute(database.db)).rows).toHaveLength(0);
  for(const query of ['?ownerId='+foreign.id,'?id='+randomUUID(),'?createdAt=bad&id='+randomUUID()])expect((await get(path+query)).statusCode).toBe(400);
});
test('current journal cursor stays stable when a newer calculation arrives',async()=>{
  const runtime=new V1RuntimeRepository(database.db),request={scenarioId,expectedRevision:1,purpose:'what_if_single_map',targetScope:null};
  for(let i=0;i<51;i++)await runtime.create(owner,{...request,requestId:randomUUID()});
  const first=V1JournalFeedSchema.parse((await get(base+'/current')).json());expect(first.items).toHaveLength(50);expect(first.nextCursor).not.toBeNull();
  await runtime.create(owner,{...request,requestId:randomUUID()});
  const second=V1JournalFeedSchema.parse((await get(base+'/current?'+new URLSearchParams(first.nextCursor!).toString())).json());
  expect(second.items).toHaveLength(1);expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items,...second.items].map(r=>r.predictionId)).size).toBe(51);
  expect((await sql`SELECT 1 FROM v1_journal_reports`.execute(database.db)).rows).toHaveLength(0);
},60000);
beforeEach(async()=>{
  database=await testDatabase();const input=await seedPredictionScenario(database.db),password=randomBytes(24).toString('base64url');
  owner=(await new AuthService(database.db).provision('synthetic-journal-owner',password)).id;
  scenarioId=(await new ScenarioRepository(database.db).save(owner,input)).id;
  app=await buildApp(readConfig({DATABASE_URL:database.url}),{db:database.db,logger:false});
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-journal-owner',password}});
  const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');csrf=login.json().csrfToken;
},30000);
afterEach(async()=>{vi.restoreAllMocks();await app?.close();await database?.close();},30000);
test('requires owner/session/CSRF/origin and rejects forged labels, owners and filters',async()=>{
  for(const url of [base,base+'/'+randomUUID()])expect((await app.inject({url})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url:base,headers:{cookie,origin:'http://localhost:5173'},payload:body()})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:base,headers:{...headers(),origin:'https://example.test'},payload:body()})).statusCode).toBe(403);
  for(const payload of [{...body(),ownerId:owner},{...body(),winner:'A'},{...body(),filters:{probability:0.9}}])expect((await post(payload)).statusCode).toBe(400);
  expect((await sql`SELECT 1 FROM v1_journal_reports`.execute(database.db)).rows).toHaveLength(0);
});
test('persists an empty nullable report, recovers exact retries and keeps snapshots across new attempts',async()=>{
  const request=body(),response=await post(request);expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
  const first=V1JournalViewSchema.parse(response.json());expect(first.summary.metrics).toMatchObject({n:0,accuracy:null,brier:null,logLoss:null});
  await new V1RuntimeRepository(database.db).create(owner,{requestId:randomUUID(),scenarioId,expectedRevision:1,purpose:'what_if_single_map',targetScope:null});
  expect((await post(request)).json()).toEqual(first);expect((await get(base+'/'+request.requestId)).json()).toEqual(first);
  expect((await post({...request,filters:{status:'what_if'}})).statusCode).toBe(409);
  const second=V1JournalViewSchema.parse((await post()).json());expect(second.revision).toBe(2);expect(second.previousSha256).toBe(first.sha256);
  expect(second.summary.counts).toMatchObject({attempts:1,whatIfAttempts:1,primaryMaps:0,cancelled:0});expect(second.rows[0]?.status).toBe('what_if');
  expect(second.rows[0]).toMatchObject({calculationStatus:'unavailable',attemptReasons:expect.arrayContaining(['NO_ACTIVE_MODEL'])});
  expect(JSON.stringify(second)).not.toMatch(/ownerId|barrels|code\/|lineupA|sourceEvidence|"binding"/);
  expect((await sql`SELECT 1 FROM v1_forecast_outcome_revisions`.execute(database.db)).rows).toHaveLength(0);
});
test('validates paging and hides foreign-owner reports while mapping bounded failures safely',async()=>{
  const saved=V1JournalViewSchema.parse((await post()).json()),foreign=randomUUID(),service=await V1JournalService.open(database.db);
  await expect(service.get(foreign,saved.requestId)).rejects.toThrow('NOT_FOUND');expect((await service.history(foreign)).items).toHaveLength(0);
  expect((await get(base+'/'+randomUUID())).statusCode).toBe(404);
  for(const url of [base+'?beforeRevision=0',base+'?ownerId='+foreign,base+'/bad',base+'/'+saved.requestId+'?offset=-1'])expect((await get(url)).statusCode).toBe(400);
  const count=(await sql`SELECT count(*)::int n FROM v1_journal_reports`.execute(database.db)).rows[0]!.n;
  const stale=new V1JournalRepository(database.db,'0'.repeat(64));
  expect((await stale.create(owner,{requestId:saved.requestId,filters:saved.summary.filters})).sha256).toBe(saved.sha256);
  await expect(stale.create(owner,body())).rejects.toThrow('journal_server_code_changed');
  expect((await sql`SELECT count(*)::int n FROM v1_journal_reports`.execute(database.db)).rows[0]!.n).toBe(count);
  vi.spyOn(V1JournalRepository.prototype,'create').mockRejectedValueOnce(Error('journal_inventory_limit'));
  const limited=await post();expect(limited.statusCode).toBe(422);expect(limited.json().error.code).toBe('JOURNAL_LIMIT');
  vi.spyOn(V1JournalRepository.prototype,'get').mockRejectedValueOnce(Error('journal_integrity'));
  const broken=await get(base+'/'+saved.requestId);expect(broken.statusCode).toBe(503);expect(broken.body).not.toContain('journal_integrity');
  vi.spyOn(V1JournalRepository.prototype,'create').mockRejectedValueOnce(Error('journal_server_code_changed'));
  expect((await post()).json().error.code).toBe('JOURNAL_CODE_CHANGED');
});
test('pages report history by immutable revision without duplicates when new reports arrive',async()=>{
  const repo=new V1JournalRepository(database.db);
  for(let i=0;i<21;i++)await repo.create(owner,body());
  const first=V1JournalHistorySchema.parse((await get()).json());expect(first.items).toHaveLength(20);expect(first.nextBeforeRevision).toBe(2);
  await repo.create(owner,body());
  const last=V1JournalHistorySchema.parse((await get(base+'?beforeRevision='+first.nextBeforeRevision)).json());
  expect(last.items.map(r=>r.revision)).toEqual([1]);expect(last.nextBeforeRevision).toBeNull();
  expect(new Set([...first.items,...last.items].map(r=>r.requestId)).size).toBe(21);
},30000);
test('rate limits report creation while keeping saved reads available',async()=>{
  const request=body();for(let i=0;i<6;i++)expect((await post(request)).statusCode).toBe(200);
  const limited=await post(request);expect(limited.statusCode).toBe(429);expect(limited.headers['retry-after']).toBeDefined();
  expect((await get(base+'/'+request.requestId)).statusCode).toBe(200);
});
