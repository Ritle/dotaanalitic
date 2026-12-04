import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {afterEach,beforeEach,expect,test,vi} from 'vitest';
import {collectSharedSchedulePage,configuredScheduleAuthority,PandaScoreQuotaRepository,readSharedSchedulePage,sql} from '@dota/db';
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
