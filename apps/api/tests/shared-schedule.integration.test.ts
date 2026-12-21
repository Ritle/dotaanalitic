import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {afterEach,beforeEach,expect,test,vi} from 'vitest';
import {collectSharedSchedulePage,configuredScheduleAuthority,PandaScoreQuotaRepository,readSharedSchedulePage,
  readSharedExtraPage,readSharedRosters,sql} from '@dota/db';
import {schedulePageEndpoint} from '@dota/contracts';
import {UpcomingService} from '../src/modules/upcoming/service.js';
import {testDatabase} from '../../../tests/helpers/postgres.js';

let server:Awaited<ReturnType<typeof testDatabase>>, operator:typeof server;
const token='synthetic-shared-schedule-token';
function page(age=0) {
  const meeting={providerMatchId:'70001',name:null,status:'not_started',scheduledAt:new Date(Date.now()+3600000).toISOString(),
    tournament:{providerTournamentId:'701',name:null},league:{providerLeagueId:'702',name:null},eventSeries:null,seriesBestOf:3,
    opponents:[{providerTeamId:'301',name:null},{providerTeamId:'302',name:null}]};
  return {data:[meeting,{...meeting,providerMatchId:'70002',opponents:meeting.opponents.slice(0,1)}],
    source:{provider:'pandascore',adapterVersion:'synthetic',endpoint:schedulePageEndpoint(1),
    fetchedAt:new Date(Date.now()-age).toISOString(),knownAt:null,payloadSha256:'0'.repeat(64),attempts:1,rateLimitRemaining:null}};
}
beforeEach(async()=>{
  server=await testDatabase();
  operator=await testDatabase();
  vi.stubEnv('NODE_ENV','development');
  vi.stubEnv('PANDASCORE_SHARED_DATABASE_URL',server.url);
  expect(configuredScheduleAuthority(operator.db)).toBeUndefined();
  await sql.raw(await readFile(new URL('../../../tools/research/schedule-feed.sql',import.meta.url),'utf8')).execute(server.db);
},60000);
afterEach(async()=>{
  vi.unstubAllEnvs();
  await operator?.close();
  await server?.close();
},30000);

function extraPage(number:number,age=45000){
  const {data,source}=page(age);
  return {data:data.map(m=>({...m,providerMatchId:String(Number(m.providerMatchId)+number*100)})),
    source:{...source,endpoint:schedulePageEndpoint(number)}};
}
async function storePage(number:number,snapshot:ReturnType<typeof page>,age?:number){
  const body=JSON.stringify(snapshot),digest=createHash('sha256').update(body).digest('hex');
  const at=age===undefined?snapshot.source.fetchedAt:new Date(Date.now()-age).toISOString();
  await sql`INSERT INTO preparation_authority.extra_pages(schedule_id,page,fetched_at,recorded_at,body,digest)
    VALUES(1,${number},${at},${at},${body},${digest})`.execute(server.db);
}
async function storeRoster(age:number,overlap=false){
  const snapshot={source:{...page(age).source,endpoint:'/tournaments/701/rosters'},
    data:[{providerTeamId:'301',name:null,players:[{providerPlayerId:'30101',name:null}]}]};
  if(overlap)snapshot.data.push({...snapshot.data[0]!,providerTeamId:'302'});
  const body=JSON.stringify(snapshot),at=snapshot.source.fetchedAt;
  await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at)
    VALUES(701,1,now()+interval '1 hour',${at})
    ON CONFLICT(stage) DO UPDATE SET attempted_at=excluded.attempted_at`.execute(server.db);
  await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,fetched_at,recorded_at,body,digest)
    VALUES(701,1,'pandascore',${at},${at},${body},${createHash('sha256').update(body).digest('hex')})`.execute(server.db);
  return snapshot;
}
test('both PCs reuse the latest page and roster, including original expiry and local evidence, without upstream calls',async()=>{
  const other=await testDatabase();
  try{
    const snapshot=extraPage(2);
    await storePage(2,extraPage(2,75000));
    await storePage(2,snapshot);
    await storeRoster(90000);
    const roster=await storeRoster(30000);
    const fetcher=vi.fn(async()=>{throw Error('unexpected provider call');});
    for(const pc of [operator,other]){
      const service=new UpcomingService(pc.db,pc===operator?token:undefined,fetcher,undefined,server.url);
      const schedule=await service.schedule(true,2);
      expect(schedule).toMatchObject({configured:true,status:'ready',snapshot});
      expect(Date.parse(schedule.expiresAt!)).toBe(Date.parse(snapshot.source.fetchedAt)+300000);
      expect((await service.linkedMatch(snapshot.data[0]!.providerMatchId))?.page).toBe(2);
      const result=await service.tournament('701',true);
      expect(result).toMatchObject({configured:true,status:'ready',snapshot:roster});
      expect(Date.parse(result!.expiresAt!)).toBe(Date.parse(roster.source.fetchedAt)+300000);
      await service.schedule(true,2);
      await service.tournament('701',true);
      expect((await sql`SELECT page FROM upcoming_page_observations`.execute(pc.db)).rows).toEqual([{page:2}]);
      expect((await sql`SELECT cache_key FROM upcoming_source_observations`.execute(pc.db)).rows).toEqual([{cache_key:'tournament:701'}]);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect((await sql`SELECT * FROM pandascore_request_quota`.execute(server.db)).rows).toHaveLength(0);
  }finally{await other.close();}
},90000);

test('superseded, failed, expired and mismatched sources cannot become a fresh snapshot',async()=>{
  await storeRoster(90000);
  await sql`UPDATE preparation_authority.worker_stages SET attempted_at=now()`.execute(server.db);
  expect(await readSharedRosters(server.db,'701')).toBeNull();
  await storeRoster(30000);
  await storeRoster(15000,true);
  await expect(readSharedRosters(server.db,'701')).rejects.toThrow('duplicate_roster_player');
  await sql`UPDATE preparation_authority.worker_stages SET failure='invalid_roster'`.execute(server.db);
  expect(await readSharedRosters(server.db,'701')).toBeNull();
  await storePage(2,extraPage(2,300001));
  expect(await readSharedExtraPage(server.db,2)).toBeNull();
  await storePage(3,extraPage(4));
  await storePage(4,extraPage(4),15000);
  await expect(readSharedExtraPage(server.db,3)).rejects.toThrow('wrong_preparation_source');
  await expect(readSharedExtraPage(server.db,4)).rejects.toThrow('wrong_preparation_source');
  const fetcher=vi.fn(async()=>Response.json([]));
  const service=new UpcomingService(operator.db,token,fetcher,undefined,server.url);
  expect(await service.schedule(true,3)).toMatchObject({reason:'source_unavailable',snapshot:null});
  expect(fetcher).not.toHaveBeenCalled();
  expect(await service.schedule(true,2)).toMatchObject({status:'ready',snapshot:{data:[]}});
  expect(fetcher).toHaveBeenCalledTimes(1);
  await new PandaScoreQuotaRepository(server.db,'').observe(429,90000,null);
  expect(await service.refreshTournamentForPreparation('701')).toMatchObject({reason:'source_unavailable',snapshot:null});
  expect(fetcher).toHaveBeenCalledTimes(1);
},60000);

test('pre-113 server falls back to the quota-controlled roster endpoint without a local quota',async()=>{
  await sql`DROP VIEW preparation_authority.current_snapshots`.execute(server.db);
  const fetcher=vi.fn(async()=>Response.json({type:'Team',rosters:[]}));
  const service=new UpcomingService(operator.db,token,fetcher,undefined,server.url);
  expect(await service.refreshTournamentForPreparation('701')).toMatchObject({status:'ready',snapshot:{data:[]}});
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect((await sql`SELECT requests_used FROM pandascore_request_quota`.execute(server.db)).rows).toEqual([{requests_used:1}]);
  expect((await sql`SELECT * FROM pandascore_request_quota`.execute(operator.db)).rows).toHaveLength(0);
},60000);
test('one publisher, one upstream budget and original expiry at the operator',async()=>{
  const snapshot=page(45000), fetchPage=vi.fn(async()=>snapshot);
  const results=await Promise.all([1,2].map(()=>collectSharedSchedulePage(server.db,fetchPage,token)));
  expect(results.filter(result=>result.status==='published')).toHaveLength(1);
  expect(fetchPage).toHaveBeenCalledTimes(1);
  expect((await sql`SELECT meeting_id FROM schedule_feed.pair_observations`.execute(server.db)).rows).toEqual([{meeting_id:'70001'}]);
  expect((await collectSharedSchedulePage(server.db,fetchPage,token)).status).toBe('cooldown');
  const provider=vi.fn(async()=>{throw Error('unexpected operator request');});
  const service=new UpcomingService(operator.db,undefined,provider,undefined,server.url);
  const response=await service.schedule(true);
  expect(response).toMatchObject({configured:true,status:'ready',snapshot});
  expect(Date.parse(response.expiresAt!)).toBe(Date.parse(snapshot.source.fetchedAt)+300000);
  await service.schedule(true);
  expect(provider).not.toHaveBeenCalled();
  expect((await sql`SELECT id FROM upcoming_source_observations`.execute(operator.db)).rows).toHaveLength(1);
  const pc=new PandaScoreQuotaRepository(operator.db,server.url),vps=new PandaScoreQuotaRepository(server.db,'');
  expect((await pc.claim()).allowed).toBe(true);
  await pc.observe(429,90000,null);
  expect((await vps.claim()).retryAfterMs).toBeGreaterThan(80000);
  expect((await sql`SELECT * FROM pandascore_request_quota`.execute(operator.db)).rows).toHaveLength(0);
});
test('failure, wrong endpoint, echo, future and stale receipts cannot fill an empty cache',async()=>{
  const provider=vi.fn(async()=>{throw Error('unexpected operator request');});
  for(const snapshot of [page(350000),page(-60000),{...page(),source:{...page().source,endpoint:'/tournaments/100/rosters'}},
    {...page(),source:{...page().source,adapterVersion:token}}]) {
    await sql`UPDATE schedule_feed.poll SET next_attempt_at='-infinity'`.execute(server.db);
    const result=await collectSharedSchedulePage(server.db,async()=>snapshot,token);
    expect(['source_unavailable','receipt_rejected']).toContain(result.status);
  }
  await expect(readSharedSchedulePage(server.db)).rejects.toThrow();
  const expired=page(360000),body=JSON.stringify(expired);
  await sql`INSERT INTO schedule_feed.pages(fetched_at,snapshot_text,snapshot_sha256,recorded_at)
    VALUES(${expired.source.fetchedAt},${body},${createHash('sha256').update(body).digest('hex')},${expired.source.fetchedAt})`.execute(server.db);
  await expect(readSharedSchedulePage(server.db)).rejects.toThrow('schedule_receipt_expired');
  expect(await new UpcomingService(operator.db,token,provider,undefined,server.url).schedule(true)).toMatchObject({status:'unavailable',reason:'source_unavailable',snapshot:null});
  expect(provider).not.toHaveBeenCalled();
});
