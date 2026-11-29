import {afterAll,beforeAll,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {sql} from '@dota/db';
import {PandaScoreClient} from '@dota/ingestion';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {checkNextBo5Final,registerBo5FinalistWorker} from '../src/bo5-finals.js';
import {createQueue} from '../src/queue.js';

let database:Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{database=await testDatabase();},120000);
afterAll(async()=>{await database?.close();});

it('registers one recurring job only with a configured PandaScore token',async()=>{
  const boss=await createQueue(database.url);
  try{
    await registerBo5FinalistWorker(boss,database.db,undefined);
    expect(await boss.getSchedules('bo5-finalist-check')).toHaveLength(0);
    await registerBo5FinalistWorker(boss,database.db,'synthetic');
    expect(await boss.getSchedules('bo5-finalist-check')).toMatchObject([{cron:'* * * * *'}]);
  }finally{await boss.stop({graceful:true,timeout:10000});}
},30000);

// Synthetic double-elimination final. Team 20 lost the upper final and won the lower final.
it('indexes a page-two TBD, waits, rejects contradictory IDs, and records the confirmed pair only once',async()=>{
  const start=new Date(Date.now()+3600000).toISOString();
  const ended=new Date(Date.now()-60000).toISOString();
  const team=(id:number)=>({type:'Team',opponent:{id}});
  const winner=(id:number)=>({type:'winner',match_id:id});
  const upper={id:11,tournament_id:4,status:'finished',end_at:ended,winner_id:10,winner_type:'Team',
    opponents:[team(10),team(20)],previous_matches:[]};
  const lower={...upper,id:12,winner_id:20,opponents:[team(30),team(20)],
    previous_matches:[{type:'loser',match_id:11},winner(9)]};
  const target={id:13,tournament_id:4,number_of_games:5,match_type:'best_of',status:'not_started',
    scheduled_at:start,end_at:null,opponents:[] as ReturnType<typeof team>[],previous_matches:[winner(12),winner(11)],
    games:[{position:1,status:'not_started',begin_at:null as string|null}]};
  const sha='a'.repeat(64),digest=(s:string)=>createHash('sha256').update(s).digest('hex');
  const payload=JSON.stringify({source:{payloadSha256:sha},data:[{providerMatchId:'13',seriesBestOf:5,name:'Grand Final: TBD',
    tournament:{providerTournamentId:'4'},status:'not_started',scheduledAt:start,opponents:[]}]});
  await sql`INSERT INTO upcoming_page_observations(page,source_endpoint,source_payload_sha256,source_fetched_at,snapshot_sha256,snapshot_text)
    VALUES (2,'/dota2/matches/upcoming?sort=scheduled_at,id&page=2&per_page=20',${sha},clock_timestamp(),${digest(payload)},${payload})`.execute(database.db);
  let requests=0;
  const check=()=>checkNextBo5Final(database.db,new PandaScoreClient({apiToken:'synthetic',maxRequests:1},{
    fetch:async url=>{
      expect(url.pathname).toBe('/tournaments/4/brackets');
      requests++;return Response.json([lower,target,upper]);
    }}));
  const retry=()=>sql`UPDATE bo5_final_watches SET next_check_at='-infinity' WHERE match_id=13`.execute(database.db);
  lower.status='running';
  expect(await check()).toBe('waiting');
  expect(await check()).toBe('idle');
  await retry();lower.status='finished';
  expect(await check()).toBe('waiting');
  await retry();target.opponents=[team(20),team(30)];
  expect(await check()).toBe('conflict');
  await retry();target.opponents=[team(20),team(10)];
  const results=await Promise.all([check(),check()]);
  expect(results.sort()).toEqual(['idle','recorded']);
  await retry();
  expect(await check()).toBe('idle');
  expect(requests).toBe(4);
  const snapshot=(await sql`SELECT upper_team_id::text,lower_team_id::text,schedule_sha,bracket_endpoint,
    recorded_at<scheduled_at AS timely FROM bo5_finalist_observations`.execute(database.db)).rows;
  expect(snapshot).toEqual([{upper_team_id:'10',lower_team_id:'20',schedule_sha:sha,
    bracket_endpoint:'/tournaments/4/brackets?sort=-id&page=1&per_page=100',timely:true}]);
  await expect(sql`UPDATE bo5_finalist_observations SET lower_team_id=30`.execute(database.db)).rejects.toThrow();

  // A first-map start overrides the provider's still-upcoming series state.
  const late=JSON.parse(payload);late.data[0].providerMatchId='14';
  await sql`INSERT INTO upcoming_source_observations(cache_key,provider,source_endpoint,source_payload_sha256,
    source_fetched_at,snapshot_sha256,snapshot_text) VALUES ('schedule','pandascore',
    '/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',${sha},clock_timestamp(),${digest(JSON.stringify(late))},${JSON.stringify(late)})`.execute(database.db);
  target.id=14;target.games[0]!.begin_at=ended;
  expect(await check()).toBe('started');
  expect(await check()).toBe('idle');
  expect((await sql`SELECT 1 FROM bo5_finalist_observations WHERE match_id=14`.execute(database.db)).rows).toHaveLength(0);
});
