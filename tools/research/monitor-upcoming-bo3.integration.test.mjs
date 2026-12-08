import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {test} from 'node:test';
import {testDatabase} from '../../tests/helpers/postgres.ts';
import {ScheduleCacheRepository,sql} from '../../packages/db/dist/index.js';
import {UpcomingService} from '../../apps/api/dist/modules/upcoming/service.js';
import {collectUpcomingBo3,registerUpcomingBo3Monitor} from './monitor-upcoming-bo3.mjs';
import {createQueue} from '../../apps/worker/dist/queue.js';
import {setTimeout as delay} from 'node:timers/promises';

const time = ms => new Date(ms).toISOString();
const sha = data => createHash('sha256').update(data).digest('hex');
test('two tournament stages, delayed opponents, concurrent capture and immutable pre-start cutoff',async()=>{
  const {db,url,close} = await testDatabase();
  try {
    const cache = new ScheduleCacheRepository(db);
    const service = new UpcomingService(db,'synthetic-token');
    const {rows:[owner]} = await sql`INSERT INTO app_users(login,password_hash)
      VALUES('synthetic-monitor',repeat('x',40)) RETURNING id`.execute(db);
    const teams=[], owners=new Map();
    for(let n=1;n<=4;n++){
      const team=String(n);
      const players=Array.from({length:5},(_,i)=>{
        const id=String(n*10+i);
        owners.set(id,id);
        return {providerPlayerId:id,playerId:id,accountId:id,identityStatus:'verified'};
      });
      teams.push(players);
      for (const p of players) {
        await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${p.playerId},'Synthetic',${p.accountId})`.execute(db);
        await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
          VALUES(${p.playerId},'opendota',${p.accountId},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
      }
      await sql`INSERT INTO teams(id,name) VALUES(${n},${'synthetic '+team})`.execute(db);
      await sql`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,
        team_id,revision,recorded_at,request,binding) VALUES (${owner.id},${randomUUID()},${n},${n},1,
        now()-interval '1 hour','{}',${JSON.stringify({usable:true,players})}::jsonb)`.execute(db);
    }
    const now=Date.now();
    const history=Array.from({length:12},(_,i)=>({
      matchId:String(300+i),seriesKey:'synthetic:'+i,startedAtUs:String(BigInt(now-3600000+i*120000)*1000n),
      completedAtUs:String(BigInt(now-3540000+i*120000)*1000n),teamAWon:i%3===0,isPro:true,
      teamA:teams[i%2*2],teamB:teams[i%2*2+1]
    }));
    const frame={owners,history,frozenAt:time(now-60000),digest:'f'.repeat(64)};
    const row=(id,stage,ids)=>({providerMatchId:id,name:null,status:'not_started',scheduledAt:time(now+3600000),
      tournament:{providerTournamentId:stage,name:null},league:{providerLeagueId:stage,name:null},
      eventSeries:{providerEventSeriesId:stage,name:null},seriesBestOf:3,
      opponents:ids.map(providerTeamId=>({providerTeamId,name:null}))});
    const a=row('1001','101',['1','2']),b=row('2001','201',['3','4']);
    const postponed=row('3001','201',['3','4']);
    async function publish(data,ms) {
      await sql`UPDATE upcoming_source_cache SET expires_at=now()-interval '1 second' WHERE cache_key='schedule'`.execute(db);
      const token=await cache.claim('schedule');
      assert.ok(token);
      const source={provider:'pandascore',adapterVersion:'synthetic',attempts:1,rateLimitRemaining:null,
        endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',
        fetchedAt:time(ms),knownAt:null,payloadSha256:sha(JSON.stringify(data))};
      await cache.publish('schedule',token,{source,data},true);
    }
    const run=()=>collectUpcomingBo3(db,page=>service.schedule(false,page),async()=>frame);
    await publish([a,{...b,opponents:[]},{...postponed,scheduledAt:time(now-10000)},
      {...a,providerMatchId:'4001',seriesBestOf:5},{...a,providerMatchId:'1847936'}],now-2000);
    const both=await Promise.all([run(),run()]);
    assert.deepEqual(both.flatMap(r=>r.slots.filter(s=>s.id===a.providerMatchId).map(s=>s.status)).sort(),['already_saved','saved']);
    assert(both.every(r=>r.coverage==='complete' && r.slots.some(s=>s.id==='2001'&&s.status==='awaiting_opponents') &&
      r.slots.some(s=>s.id==='1847936'&&s.status==='registered_study') && !r.slots.some(s=>s.id==='4001')));
    await publish([a,b,postponed],now-1000);
    const next=await run();
    assert.deepEqual(next.slots.map(s=>s.status),['already_saved','saved','closed']);
    const {rows}=await sql`SELECT provider_match_id::text AS id,snapshot_text,captured_at,deadline
      FROM bo3_monitor_forecasts ORDER BY provider_match_id`.execute(db);
    assert.deepEqual(rows.map(r=>r.id),['1001','2001']);
    for(const entry of rows){
      const privateSnapshot=JSON.parse(entry.snapshot_text);
      assert(privateSnapshot.candidate>0 && privateSnapshot.candidate<1 && entry.captured_at<entry.deadline);
      assert.equal(privateSnapshot.teamA.length,5);
    }
    assert(!JSON.stringify(next).includes('candidate'));
    await assert.rejects(sql`DELETE FROM bo3_monitor_forecasts`.execute(db));

    // A cached fixture moved to another page with different participants.
    // Neither revision may win merely because the scanner visited its page last.
    const changed={...a,opponents:b.opponents};
    const fillers=Array.from({length:19},(_,i)=>({...a,providerMatchId:String(5000+i),seriesBestOf:1}));
    const fromPages=async page=>({status:'ready',reason:null,snapshot:{data:page===1?[a,...fillers]:[changed]}});
    const conflict=await collectUpcomingBo3(db,fromPages,()=>assert.fail('unexpected scoring'));
    assert.deepEqual(conflict,{coverage:'complete',pages:2,slots:[{id:'1001',status:'conflicting_pages'}]});
    const interrupted=await collectUpcomingBo3(db,async page=>page===1
      ? {status:'ready',snapshot:{data:[...fillers,{...a,seriesBestOf:5}]}}
      : {status:'unavailable'},()=>assert.fail('unexpected scoring'));
    assert.deepEqual(interrupted,{coverage:'page_unavailable',pages:1,slots:[]});

    const queue='bo3-upcoming-monitor',boss=await createQueue(url);
    try {
      await registerUpcomingBo3Monitor(boss,db,{PANDASCORE_API_TOKEN:'synthetic-token'});
      assert.deepEqual((await boss.getSchedules(queue)).map(s=>s.cron),['*/15 * * * *']);
      const jobId=await boss.send(queue,{});
      const deadline=Date.now()+20000;
      let job;
      do {
        job=await boss.getJobById(queue,jobId);
        if (job?.state==='completed' || job?.state==='failed') break;
        await delay(100);
      } while(Date.now()<deadline);
      assert.equal(job?.state,'completed');
      assert.deepEqual(job.output.slots.map(s=>s.status),['already_saved','already_saved','closed']);
      const resultsQueue='bo3-monitor-results';
      assert.deepEqual((await boss.getSchedules(resultsQueue)).map(s=>s.cron),['5,20,35,50 * * * *']);
      const resultJobId=await boss.send(resultsQueue,{});
      const resultDeadline=Date.now()+20000;
      do {
        job=await boss.getJobById(resultsQueue,resultJobId);
        if (job?.state==='completed' || job?.state==='failed') break;
        await delay(100);
      } while(Date.now()<resultDeadline);
      assert.equal(job?.state,'completed');
      assert.deepEqual(job.output,{forecasts:2,eligible:0});
    } finally {await boss.stop({graceful:true});}
    const moved=row('8001','201',['1','4']);
    await publish([moved],Date.now()-50);
    const oldPage=await service.schedule(false);
    await publish([{...moved,seriesBestOf:5}],Date.now()-10);
    const stale=await collectUpcomingBo3(db,async()=>oldPage,async()=>frame);
    assert.equal(stale.slots[0].status,'outside_capture_window');
  } finally {await close();}
});
