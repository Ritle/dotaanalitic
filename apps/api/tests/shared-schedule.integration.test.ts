import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {afterEach,beforeEach,expect,test,vi} from 'vitest';
import {collectSharedSchedulePage,configuredScheduleAuthority,PandaScoreQuotaRepository,readSharedSchedulePage,
  readSharedExtraPage,readSharedRosters,resolveSharedPreparation,sql} from '@dota/db';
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

test('preparation retains the complete overlapping receipt while strict roster reads still reject it',async()=>{
  const roster=await storeRoster(30000,true);
  const fetcher=vi.fn(async()=>{throw Error('unexpected provider call');});
  const service=new UpcomingService(operator.db,token,fetcher,undefined,server.url);
  expect(await service.refreshTournamentForPreparation('701')).toMatchObject({status:'ready',snapshot:roster});
  await expect(readSharedRosters(server.db,'701')).rejects.toThrow('duplicate_roster_player');
  expect(fetcher).not.toHaveBeenCalled();
  const {rows}=await sql<{snapshot_text:string}>`SELECT snapshot_text FROM upcoming_source_observations`.execute(operator.db);
  expect(rows.map(r=>JSON.parse(r.snapshot_text))).toEqual([roster]);
  const team=roster.data[0]!;
  for(const data of [[team,team],[{...team,players:[...team.players,...team.players]}]]){
    const invalid=new UpcomingService(operator.db,token,async()=>Response.json({type:'Team',rosters:data.map(t=>({
      id:t.providerTeamId,name:t.name,players:t.players.map(p=>({id:p.providerPlayerId,name:p.name}))
    }))}));
    expect(await invalid.refreshTournamentForPreparation('70'+(data.length+1))).toMatchObject({status:'unavailable',snapshot:null});
  }
},60000);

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

test('two operators on a worker miss share one quota slot per key and the original expiry',async()=>{
  const other=await testDatabase();
  try{
    const fetcher=vi.fn(async(url:URL)=>{
      await new Promise(resolve=>setTimeout(resolve,150));
      return Response.json(url.pathname.endsWith('/rosters')?{type:'Team',rosters:[]}:[]);
    });
    const pcs=[operator,other].map(pc=>new UpcomingService(pc.db,token,fetcher,undefined,server.url));
    const rosters=await Promise.all(pcs.map(pc=>pc.refreshTournamentForPreparation('701')));
    expect(fetcher).toHaveBeenCalledTimes(1);
    for(const result of rosters){
      expect(result).toMatchObject({status:'ready',snapshot:{data:[]}});
      expect(result.snapshot).toEqual(rosters[0]!.snapshot);
      expect(Date.parse(result.expiresAt!)).toBe(Date.parse(result.snapshot!.source.fetchedAt)+300000);
    }
    await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity'`.execute(server.db);
    const schedule=await pcs[0]!.schedule(true,2);
    expect(schedule.status).toBe('ready');
    const reader=new UpcomingService(other.db,undefined,fetcher,undefined,server.url);
    expect(await reader.schedule(true,2)).toMatchObject({status:'ready',snapshot:schedule.snapshot,expiresAt:schedule.expiresAt});
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await sql`SELECT requests_used FROM pandascore_request_quota`.execute(server.db)).rows).toEqual([{requests_used:2}]);
    expect((await sql`SELECT cache_key FROM preparation_authority.current_requests ORDER BY cache_key`.execute(server.db)).rows)
      .toEqual([{cache_key:'page:2'},{cache_key:'tournament:701'}]);
    expect((await sql`SELECT * FROM preparation_authority.current_snapshots`.execute(server.db)).rows).toEqual([]);
  }finally{await other.close();}
},90000);

test('request cache rejects invalid publications, prefers newer worker data and refreshes expired entries',async()=>{
  const load=vi.fn(async()=>extraPage(2,60000));
  for(const snapshot of [extraPage(3),extraPage(2,310000),extraPage(2,-60000),
    {...extraPage(2),source:{...extraPage(2).source,adapterVersion:token}}]){
    const once=vi.fn(async()=>snapshot);
    await expect(resolveSharedPreparation(server.db,2,once,token)).rejects.toThrow();
    expect(once).toHaveBeenCalledTimes(1);
  }
  expect((await sql`SELECT * FROM preparation_authority.request_cache`.execute(server.db)).rows).toHaveLength(0);
  const first=await resolveSharedPreparation(server.db,2,load,token);
  await storePage(2,extraPage(2,90000));
  expect(await resolveSharedPreparation(server.db,2,load,token)).toEqual(first);
  const newer=extraPage(2,15000);
  await storePage(2,newer);
  expect(await resolveSharedPreparation(server.db,2,load,token)).toEqual(newer);
  expect(load).toHaveBeenCalledTimes(1);
  await sql`UPDATE preparation_authority.request_cache SET fetched_at=fetched_at-interval '6 minutes',
    recorded_at=recorded_at-interval '6 minutes',cache_key='page:4'`.execute(server.db);
  const replacement=extraPage(4);
  expect(await resolveSharedPreparation(server.db,4,async()=>replacement,token)).toEqual(replacement);
  expect((await sql`SELECT cache_key FROM preparation_authority.request_cache`.execute(server.db)).rows).toEqual([{cache_key:'page:4'}]);
  const roster={source:{...page(90000).source,endpoint:'/tournaments/701/rosters'},data:[]};
  await resolveSharedPreparation(server.db,'701',async()=>roster,token);
  await storeRoster(60000);
  await sql`UPDATE preparation_authority.worker_stages SET failure='invalid_roster'`.execute(server.db);
  expect((await sql`SELECT * FROM preparation_authority.current_requests WHERE cache_key='tournament:701'`.execute(server.db)).rows).toEqual([]);
  const fresh={...roster,source:{...roster.source,fetchedAt:new Date().toISOString()}};
  expect(await resolveSharedPreparation(server.db,'701',async()=>fresh,token)).toEqual(fresh);
},60000);

test('a small workstation clock lead preserves fetchedAt and never publishes a future receipt',async()=>{
  const load=vi.fn(async()=>{
    const snapshot=extraPage(3);
    const {rows:[row]}=await sql<{stamp:Date}>`SELECT clock_timestamp()+interval '400 milliseconds' AS stamp`.execute(server.db);
    snapshot.source.fetchedAt=row!.stamp.toISOString();
    return snapshot;
  });
  const first=await resolveSharedPreparation(server.db,3,load,token);
  const original=await load.mock.results[0]!.value;
  expect(first).toEqual(original);
  const {rows}=await sql<{fetched_at:Date;recorded_at:Date}>`SELECT fetched_at,recorded_at
    FROM preparation_authority.current_requests WHERE cache_key='page:3'`.execute(server.db);
  expect(rows[0]!.fetched_at.toISOString()).toBe(original.source.fetchedAt);
  expect(rows[0]!.recorded_at.getTime()).toBeGreaterThanOrEqual(rows[0]!.fetched_at.getTime());
  expect(await resolveSharedPreparation(server.db,3,load,token)).toEqual(original);
  expect(load).toHaveBeenCalledTimes(1);
},60000);

test.each([112,113])('server %i keeps the old shared read and quota-controlled fallback',async version=>{
  await sql`DROP VIEW preparation_authority.current_requests`.execute(server.db);
  if(version===112)await sql`DROP VIEW preparation_authority.current_snapshots`.execute(server.db);
  const fetcher=vi.fn(async()=>Response.json({type:'Team',rosters:[]}));
  const service=new UpcomingService(operator.db,token,fetcher,undefined,server.url);
  if(version===113){
    const snapshot=extraPage(2);
    await storePage(2,snapshot);
    expect(await service.schedule(true,2)).toMatchObject({status:'ready',snapshot});
  }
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
