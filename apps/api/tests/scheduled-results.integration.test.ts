import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {beforeEach,afterEach,expect,test,vi} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {V1ScheduledBindingViewSchema,V1ScheduledOutcomeViewSchema,V1ScheduledOutcomeHistorySchema} from '@dota/contracts';
import {sql,V1PredictionService,V1ScheduledResultService,V1RuntimeRepository,V1ScheduleResultRepository,V1JournalRepository} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {seedScheduledResult} from '../../../tests/helpers/scheduled-result.js';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {AuthService} from '../src/modules/auth/service.js';
import {readBo3SeriesSelection} from '../src/modules/scenarios/bo3-series-evidence.js';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,f:Awaited<ReturnType<typeof seedScheduledResult>>,owner:string,cookie:string,csrf:string;
const root=()=>`/api/v1/schedule-targets/${f.target.record.request.requestId}/forecasts/${f.forecast.snapshot.request.requestId}`;
const headers=()=>({cookie,origin:'http://localhost:5173','x-csrf-token':csrf});
const post=(suffix:string,payload:unknown)=>app.inject({method:'POST',url:root()+suffix,headers:headers(),payload});
const get=(suffix:string)=>app.inject({url:root()+suffix,headers:{cookie}});
const refresh=(expectedRevision=0)=>({requestId:randomUUID(),expectedRevision});
beforeEach(async()=>{
  database=await testDatabase();const password=randomBytes(24).toString('base64url');owner=(await new AuthService(database.db).provision('synthetic-result-owner',password)).id;
  f=await seedScheduledResult(database.db,owner);app=await buildApp(readConfig({DATABASE_URL:database.url}),{db:database.db,logger:false});
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-result-owner',password}});
  const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');csrf=login.json().csrfToken;
},30000);
afterEach(async()=>{vi.restoreAllMocks();await app?.close();await database?.close();},30000);
async function reviewSeries(seriesId:string,played:{startedAt:string;endedAt:string},revision:number) {
  const {db}=database;
  await sql`INSERT INTO tournament_history_organizations(owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
    VALUES (${owner},74,111,71,repeat('a',64),ARRAY[5,6]),(${owner},75,222,71,repeat('b',64),ARRAY[7,8]) ON CONFLICT DO NOTHING`.execute(db);
  const members=[{seriesId,fixtureId:f.meeting.providerMatchId,bestOf:3,...played}];
  await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,
    low_org_decision,high_org_decision,opendota_league_id,revision,covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
    SELECT ${owner},72,73,71,74,75,a.decision_id,b.decision_id,77,${revision},${played.startedAt},${played.endedAt},false,
      ${JSON.stringify(members)}::jsonb,'synthetic:direct-link',repeat('d',64),now()
    FROM tournament_history_organizations a,tournament_history_organizations b
    WHERE a.owner_user_id=${owner} AND b.owner_user_id=${owner} AND a.panda_team_id=74 AND b.panda_team_id=75`.execute(db);
}
test('a reviewed BO3 link cannot supersede a different accepted first-map binding',async()=>{
  const {db}=database, id=f.meeting.providerMatchId;
  const played={startedAt:new Date(f.start*1000).toISOString(),endedAt:new Date((f.start+1)*1000).toISOString()};
  const meeting={providerMatchId:id,leagueId:'72',editionId:'73',tournamentId:'71',teamA:{providerTeamId:'74'},teamB:{providerTeamId:'75'}};
  await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of)
    VALUES (77,11,22,'opendota','654',3)`.execute(db);
  await reviewSeries('654',played,1);
  expect(await readBo3SeriesSelection(db,owner,meeting,played)).toMatchObject({seriesId:'654',basis:'direct'});
  expect((await post('/result-binding',f.bindingBody())).statusCode).toBe(200);
  expect(await readBo3SeriesSelection(db,owner,meeting,played)).toMatchObject({reason:'BINDING_CONFLICT'});
});
test('BO3 shows the source score and independently verifies every bound map before naming it confirmed',async()=>{
  const id=f.meeting.providerMatchId,series='/api/v1/forecast-journal/series';
  const readRow=async()=>{const response=await app.inject({url:series,headers:{cookie}});
    expect(response.statusCode).toBe(200);return response.json().items[0];};
  const attempt=await app.inject({method:'POST',url:'/api/v1/upcoming/'+id+'/series-forecast/attempts',
    headers:headers(),payload:{requestId:randomUUID(),baseRevision:0}});
  expect(attempt.statusCode).toBe(200);
  const check=series+'/'+id+'/result/refresh';
  expect((await app.inject({method:'POST',url:check,headers:{cookie,origin:'http://localhost:5173'},payload:{}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:series+'/19/result/refresh',headers:headers(),payload:{}})).statusCode).toBe(404);
  const time=(offset:number)=>new Date((f.start+offset)*1000).toISOString();
  const data={id,name:'Synthetic BO3',videogame:{slug:'dota-2'},league_id:72,serie_id:73,tournament_id:71,
    status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,
    begin_at:time(0),end_at:time(11),winner_id:74,winner_type:'Team',
    opponents:[75,74].map(n=>({type:'Team',opponent:{id:n,name:null}})),results:[{team_id:75,score:0},{team_id:74,score:2}],
    games:[0,10].map((offset,i)=>({id:i+100,position:i+1,match_id:id,status:'finished',finished:true,forfeit:false,
      begin_at:time(offset),end_at:time(offset+1),winner:{id:74,type:'Team'}}))};
  const save=async()=>{
    const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
    const bytes=JSON.stringify({data,source:{provider:'pandascore',endpoint:'/matches/'+id,
      fetchedAt:new Date().toISOString(),payloadSha256:hash(JSON.stringify(data))}});
    await sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal)
      VALUES(${id},${bytes},${hash(bytes)},true)`.execute(database.db);
  };
  expect((await readRow()).result).toBeUndefined();
  await save();
  expect((await readRow()).result).toMatchObject({state:'provider',scoreA:2,scoreB:0});
  const second=await f.addSecondMap();
  const beforeBinding=await readRow();
  expect(beforeBinding.result).toMatchObject({state:'provider',reason:'SCOPE_MAPPING_MISSING',scoreA:2,scoreB:0});
  expect(beforeBinding.countsInMetrics).toBe(false);
  expect(await sql`SELECT id FROM matches WHERE id IN (${f.matchId},${second}) AND is_pro=true`.execute(database.db))
    .toMatchObject({rows:[expect.anything(),expect.anything()]});
  expect((await sql`SELECT 1 FROM v1_schedule_result_bindings`.execute(database.db)).rows).toHaveLength(0);
  expect((await post('/result-binding',f.bindingBody())).statusCode).toBe(200);
  const checked=await app.inject({method:'POST',url:check,headers:headers(),payload:{}});
  expect(checked.statusCode).toBe(200);
  expect(checked.json()).toMatchObject({state:'verified',maps:[{providerGameId:'100',matchId:f.matchId},{providerGameId:'101',matchId:second}]});
  expect((await readRow()).countsInMetrics).toBe(false);
  const played={startedAt:time(0),endedAt:time(11)};
  await reviewSeries('321',played,1);
  expect((await readRow()).result).toMatchObject({state:'verified',seriesId:'321',bindingBasis:'first_map'});
  await reviewSeries('654',played,2);
  expect((await readRow()).result).toMatchObject({state:'provider',reason:'BINDING_CONFLICT'});
  await reviewSeries('321',played,3);
  expect((await readRow()).result.state).toBe('verified');
  await sql`UPDATE matches SET is_pro=false WHERE id=${second}`.execute(database.db);
  expect((await readRow()).result.state).toBe('provider');
  data.serie_id=99;await save();
  expect((await readRow()).result).toMatchObject({state:'unresolved',reason:'SERIES_SCOPE_CHANGED'});
  expect((await readRow()).snapshot).toEqual(attempt.json().snapshot);
  await sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal)
    VALUES(${id},'broken',repeat('a',64),false)`.execute(database.db);
  expect((await readRow()).result.state).toBe('invalid_receipt');
});
test('protects owner/session/CSRF/origin and refuses labels, redirection and backdated clocks',async()=>{
  for(const suffix of ['/result-binding','/outcomes'])expect((await app.inject({url:root()+suffix})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url:root()+'/result-binding',headers:{cookie,origin:'http://localhost:5173'},payload:f.bindingBody()})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:root()+'/outcomes',headers:{...headers(),origin:'https://example.test'},payload:refresh()})).statusCode).toBe(403);
  for(const patch of [{confirmedByOwner:false},{teamAWon:true},{predictionRequestId:randomUUID(),reviewedAt:'2000-01-01T00:00:00Z'}])expect((await post('/result-binding',{...f.bindingBody(),...patch})).statusCode).toBe(400);
  expect((await post('/outcomes',{...refresh(),matchId:f.matchId})).statusCode).toBe(400);
  expect((await sql`SELECT 1 FROM v1_schedule_result_bindings`.execute(database.db)).rows).toHaveLength(0);
});
test('persists a private binding and verified summary, deduplicates retries and preserves the prediction',async()=>{
  expect((await get('/result-binding')).json()).toEqual({binding:null});const body=f.bindingBody(),response=await post('/result-binding',body);
  expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
  const binding=V1ScheduledBindingViewSchema.parse(response.json());expect(binding.matchId).toBe(f.matchId);expect(response.body).not.toMatch(/ownerId|verification|mapNumberEvidence|source_payload|barrels/);
  expect((await post('/result-binding',body)).json()).toEqual(binding);expect((await get('/result-binding')).json()).toEqual({binding});
  expect((await post('/result-binding',{...body,providerSeriesId:'999'})).statusCode).toBe(409);
  const r=refresh(),a=await post('/outcomes',r);expect(a.statusCode).toBe(200);
  const outcome=V1ScheduledOutcomeViewSchema.parse(a.json());expect(outcome.result).toMatchObject({status:'linked',prospectiveEligible:false,rosterStatus:'matched',reasons:['NO_ISSUED_PROBABILITY'],outcome:{teamAWon:true}});
  expect(a.body).not.toMatch(/mapNumberEvidence|source_payload|ownerId/);expect((await post('/outcomes',r)).json()).toEqual(outcome);
  expect((await new V1RuntimeRepository(database.db).get(owner,f.forecast.snapshot.request.requestId))?.sha256).toBe(f.forecast.sha256);
  expect((await sql`SELECT 1 FROM training_dataset_versions`.execute(database.db)).rows).toHaveLength(0);
});
test('scopes reads and retries to the selected forecast and target before repository nonce recovery',async()=>{
  const body=f.bindingBody();expect((await post('/result-binding',body)).statusCode).toBe(200);
  const r=refresh();expect((await post('/outcomes',r)).statusCode).toBe(200);
  const wrong=`/api/v1/schedule-targets/${randomUUID()}/forecasts/${f.forecast.snapshot.request.requestId}`;
  for(const suffix of ['/result-binding','/outcomes'])expect((await app.inject({url:wrong+suffix,headers:{cookie}})).statusCode).toBe(404);
  expect((await app.inject({method:'POST',url:wrong+'/result-binding',headers:headers(),payload:body})).statusCode).toBe(404);
  const predictions=await V1PredictionService.open(database.db),service=new V1ScheduledResultService(database.db,predictions);
  await expect(service.binding(randomUUID(),f.target.record.request.requestId,f.forecast.snapshot.request.requestId)).rejects.toThrow('NOT_FOUND');
  const other=await new V1RuntimeRepository(database.db).create(owner,{...f.forecast.snapshot.request,requestId:randomUUID()});
  const url=`/api/v1/schedule-targets/${f.target.record.request.requestId}/forecasts/${other.snapshot.request.requestId}/outcomes`;
  expect((await app.inject({method:'POST',url,headers:headers(),payload:r})).statusCode).toBe(409);
});
test('requires independent verified professional-map evidence and a saved binding before refresh',async()=>{
  expect((await post('/outcomes',refresh())).statusCode).toBe(409);
  expect((await post('/result-binding',{...f.bindingBody(),matchId:'999'})).statusCode).toBe(409);
  expect((await post('/result-binding',{...f.bindingBody(),providerSeriesId:'999'})).statusCode).toBe(409);
  await sql`UPDATE matches SET is_pro=false WHERE id=${f.matchId}`.execute(database.db);
  const invalid=await post('/result-binding',f.bindingBody());expect(invalid.statusCode).toBe(409);expect(invalid.json().error.code).toBe('schedule_result_map_unverified');
  expect((await sql`SELECT 1 FROM v1_schedule_result_bindings`.execute(database.db)).rows).toHaveLength(0);
  expect((await get('/outcomes')).json().items).toHaveLength(0);
});
test('uses CAS for fresh checks and retains exact prior outcomes and reports after a source correction',async()=>{
  const b=V1ScheduledBindingViewSchema.parse((await post('/result-binding',f.bindingBody())).json()),request=refresh();
  const first=V1ScheduledOutcomeViewSchema.parse((await post('/outcomes',request)).json());
  const reports=new V1JournalRepository(database.db),report=await reports.create(owner,{requestId:randomUUID(),filters:{}});
  expect((await post('/outcomes',refresh())).statusCode).toBe(409);
  await f.ingest(false);const second=V1ScheduledOutcomeViewSchema.parse((await post('/outcomes',refresh(1))).json());
  expect(second.revision).toBe(2);expect(second.result.outcome?.teamAWon).toBe(false);expect(second.previousSha256).toBe(first.sha256);
  expect((await post('/outcomes',request)).json()).toEqual(first);expect((await get('/result-binding')).json()).toEqual({binding:b});
  expect((await get('/outcomes')).json().items.map((r:{revision:number})=>r.revision)).toEqual([2,1]);
  expect(await reports.get(owner,report.report.request.requestId)).toEqual(report);
});
test('pages immutable revisions with a stable exclusive cursor even after new results arrive',async()=>{
  const predictions=await V1PredictionService.open(database.db),service=new V1ScheduledResultService(database.db,predictions),target=f.target.record.request.requestId,forecast=f.forecast.snapshot.request.requestId;
  await service.bind(owner,target,forecast,f.bindingBody());
  async function change(i:number){
    await sql`UPDATE match_players SET player_id=NULL WHERE match_id=${f.matchId}`.execute(database.db);
    await sql`UPDATE match_players SET player_id=CASE WHEN player_slot=0 AND ${i%2===1} THEN 106 WHEN player_slot=128 AND ${i%2===1} THEN 101
      WHEN side='radiant' THEN player_slot+101 ELSE player_slot-22 END WHERE match_id=${f.matchId}`.execute(database.db);
    return service.refresh(owner,target,forecast,refresh(i));
  }
  for(let i=0;i<21;i++)await change(i);
  const first=V1ScheduledOutcomeHistorySchema.parse((await get('/outcomes')).json());expect(first.items).toHaveLength(20);expect(first.nextBeforeRevision).toBe(2);
  await change(21);const last=V1ScheduledOutcomeHistorySchema.parse((await get('/outcomes?beforeRevision=2')).json());expect(last.items.map(r=>r.revision)).toEqual([1]);
  expect((await get('/outcomes?beforeRevision=0')).statusCode).toBe(400);expect((await get('/result-binding?ownerId=other')).statusCode).toBe(400);
},30000);
test('bounds concurrent result mutations before waiting for database locks',async()=>{
  const original=V1ScheduleResultRepository.prototype.bind;let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(r=>{enter=r;}),wait=new Promise<void>(r=>{release=r;});
  vi.spyOn(V1ScheduleResultRepository.prototype,'bind').mockImplementation(async function(this:V1ScheduleResultRepository,...args){enter();await wait;return original.apply(this,args);});
  const pending=post('/result-binding',f.bindingBody());await entered;
  try{const blocked=await Promise.race([post('/outcomes',refresh()),new Promise<null>(r=>setTimeout(()=>r(null),5000))]);expect(blocked?.statusCode).toBe(429);expect(blocked?.headers['retry-after']).toBe('1');}
  finally{release();}expect((await pending).statusCode).toBe(200);
});
test('rate limits binding and refresh mutations while preserving readonly recovery',async()=>{
  const b=f.bindingBody();for(let i=0;i<6;i++)expect((await post('/result-binding',b)).statusCode).toBe(200);
  expect((await post('/result-binding',b)).statusCode).toBe(429);expect((await get('/result-binding')).statusCode).toBe(200);
  const r=refresh();for(let i=0;i<6;i++)expect((await post('/outcomes',r)).statusCode).toBe(200);
  expect((await post('/outcomes',r)).statusCode).toBe(429);expect((await get('/outcomes')).statusCode).toBe(200);
});
