import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {collect} from './bo3-vps/collect.mjs';
import {refreshRoster,stageSides} from './bo3-vps/rosters.mjs';
import {latest,serverReport} from './bo3-vps/accounts.mjs';
import {publish as publishAccounts} from './bo3-vps/accounts-service/service.mjs';
import pg from 'pg';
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
        await sql`INSERT INTO players(id,nickname,opendota_account_id,created_at)
          VALUES(${p.playerId},'Synthetic',${p.accountId},now()-interval '2 hours')`.execute(db);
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

    const script=async name=>sql.raw(await readFile(new URL(name,import.meta.url),'utf8')).execute(db);
    await script('schedule-feed.sql');
    await script('bo3-vps/schema.sql');
    const put=async(data,ms)=>{
      const source={...oldPage.snapshot.source,fetchedAt:time(ms),payloadSha256:sha(JSON.stringify(data))};
      const body=JSON.stringify({data,source});
      await sql`INSERT INTO schedule_feed.pages(fetched_at,snapshot_text,snapshot_sha256)
        VALUES(${source.fetchedAt},${body},${sha(body)})`.execute(db);
    };
    const recent=Date.now();
    await put([a],recent-360000);
    const capture=()=>collect(db,frame,'a'.repeat(64));
    await assert.rejects(collect(db,frame,'invalid release'));
    await assert.rejects(capture(),/stale_schedule/);
    assert.equal((await script('bo3-vps/watch.sql')).rows[0].code,'stale_schedule');
    assert.equal((await script('bo3-vps/watch.sql')).rows.length,0);
    await put([{...postponed,scheduledAt:time(recent-10000),opponents:[]}],recent-20000);
    await put([a,postponed,{...b,opponents:[],scheduledAt:time(recent+900000)},
      {...a,providerMatchId:'1847936'},{...a,providerMatchId:'9001',seriesBestOf:5}],recent-2000);
    assert.equal((await script('bo3-vps/watch.sql')).rows[0].code,'collector_stalled');
    await db.transaction().execute(async tx=>{
      const watchdog=sql.raw(await readFile(new URL('bo3-vps/watch.sql',import.meta.url),'utf8'));
      for (const reason of ['timer_disabled','collector_failed']) {
        await sql`SELECT set_config('bo3_watch.runtime',${reason},true)`.execute(tx);
        assert.equal((await watchdog.execute(tx)).rows[0].code,reason);
        assert.equal((await watchdog.execute(tx)).rows.length,0);
      }
    });
    const runs=await Promise.all([capture(),capture()]);
    assert.equal(runs.filter(r=>r.status==='already_processed').length,1);
    assert.deepEqual(runs.find(r=>r.slots).slots.map(s=>s.status),
      ['saved','closed','awaiting_opponents','registered_study']);
    assert(!JSON.stringify(runs).includes('candidate'));
    assert.equal((await script('bo3-vps/watch.sql')).rows[0].code,'forecast_at_risk');
    const identities=teams.flat().map(p=>({externalAccountId:p.accountId,playerId:p.playerId,provider:'opendota',
      status:'verified',knownAt:null,eventAt:null,fetchedAt:time(now-3600000),source:'synthetic',
      evidenceRef:'test',observationId:p.accountId}));
    await sql`DELETE FROM player_external_accounts`.execute(db);
    await put([a,b],recent-1500);
    const replay=await collect(db,{...frame,identities},'a'.repeat(64));
    assert.deepEqual(replay.slots.map(s=>s.status),['already_saved','saved']);
    assert.equal((await script('bo3-vps/watch.sql')).rows[0].code,'ok');
    const {rows:captured}=await sql`SELECT meeting,snapshot_text FROM bo3_watch.forecasts ORDER BY meeting`.execute(db);
    assert.equal(captured.length,2);
    assert.equal(JSON.parse(captured[0].snapshot_text).candidate,JSON.parse(rows[0].snapshot_text).candidate);
    await assert.rejects(sql`DELETE FROM bo3_watch.forecasts`.execute(db));
    await put([{...a,opponents:b.opponents},moved],recent-1000);
    const conflictProof={...identities[0],playerId:'777',observationId:'conflict'};
    const refused=await collect(db,{...frame,identities:[...identities,conflictProof]},'a'.repeat(64));
    assert.deepEqual(refused.slots.map(s=>s.status),['changed_opponents','unverified_identity']);
    await put([a,a],recent-500);
    await assert.rejects(capture(),/duplicate_fixture/);

    // Five existing account decisions can follow players to another tournament team.
    // No new owner binding is created, and an unavailable member cannot be guessed.
    const request=row('9501','301',['5','2']),partial=row('9502','301',['6','2']);
    await sql`INSERT INTO provider_player_links(owner_user_id,provider,external_player_id,player_id,account_id,binding_id,recorded_at)
      SELECT owner_user_id,'pandascore',(p->>'providerPlayerId')::bigint,(p->>'playerId')::bigint,
        p->>'accountId',id,recorded_at FROM expected_roster_catalogue_bindings,
        LATERAL jsonb_array_elements(binding->'players') p WHERE provider_team_id=1`.execute(db);
    await put([request,partial],recent-300);
    const runFeed=()=>collect(db,{...frame,identities},'a'.repeat(64));
    const first=await runFeed();
    assert.equal(first.slots[0].lineups[0].reason,'waiting_roster');
    let queries=0;
    const load=async stage=>{
      queries++;
      assert.equal(stage,'301');
      const source={...oldPage.snapshot.source,endpoint:'/tournaments/301/rosters',fetchedAt:time(Date.now()-10)};
      const team=(providerTeamId,list)=>({providerTeamId,name:null,players:list.map(providerPlayerId=>({providerPlayerId,name:null}))});
      return {source,data:[team('5',teams[0].map(p=>p.providerPlayerId)),team('6',['61','62','63','64','65']),
        team('7',['71','72','73','74','75','76'])]};
    };
    const feed=()=>refreshRoster(db,load);
    const pair=await Promise.all([feed(),feed()]);
    assert.equal(pair.filter(x=>x.status==='received').length,1);
    assert.equal((await feed()).status,'idle');
    assert.equal(queries,1);
    const detail=async(ms,stage='301',team='5',bindings=[])=>{
      const details=[];
      const result=await stageSides(db,{stage,fetched:new Date(ms)},[team],bindings,owners,details);
      assert.equal(result.length,0);
      return details[0]?.reason;
    };
    assert.equal(await detail(recent),'waiting_roster');
    assert.equal(await detail(Date.now()+22000000),'waiting_roster');
    assert.equal(await detail(Date.now()+1000,'302'),'waiting_roster');
    assert.equal(await detail(Date.now()+1000,'301','7'),'roster_size');
    assert.equal(await detail(Date.now()+1000,'301','5',[{team:'5',binding:{usable:false}}]),undefined);
    await delay(20);
    await put([request,partial],Date.now()-1);
    const resolved=await runFeed();
    assert.deepEqual(resolved.slots.map(s=>s.status),['saved','awaiting_verified_lineups']);
    assert.equal(resolved.slots[0].lineups[0].reason,'linked_roster');
    assert.equal(resolved.slots[1].lineups[0].missing.length,5);
    const gap=resolved.slots[1].lineups[0];
    assert.match(gap.rosterSha,/^[0-9a-f]{64}$/);
    assert.deepEqual(gap.review,gap.missing.map(id=>({id,name:null,anchor:null,blocked:false})));
    const gaps=await latest({query:query=>sql.raw(query).execute(db)});
    assert.equal(gaps.length,1);
    assert.deepEqual(gaps[0].review,gap.review);
    assert.equal(gaps[0].rosterSha,gap.rosterSha);
    await script('bo3-vps/accounts-service/reports.sql');
    const client=new pg.Client({connectionString:url});
    await client.connect();
    try {
      let rendered=0;
      const release='c'.repeat(64);
      const source=async cutoff=>({refs:[sha('profiles')],render:async(rows,page)=>{
        rendered++;
        return {page,cutoff,teams:rows.map(r=>({team:r.team}))};
      }});
      const save=async(load=source)=>{
        await client.query('BEGIN');
        try {
          const result=await publishAccounts(client,release,load);
          await client.query('COMMIT');
          return result.status;
        } catch(e) {await client.query('ROLLBACK');throw e;}
      };
      await assert.rejects(serverReport(client),/pending/);
      await assert.rejects(save(async()=>{throw Error('offline');}),/offline/);
      assert.equal(await save(),'created');
      assert.equal(await save(),'already_processed');
      const first=await serverReport(client);
      assert.equal(first.result.page,first.result.computedOn);
      await put([request,partial],Date.now()-1);
      await runFeed();
      await assert.rejects(serverReport(client),/pending/);
      assert.equal(await save(),'reused');
      assert.equal(rendered,1);
      const again=await serverReport(client);
      assert.equal(again.key,first.key);
      assert.equal(again.result.computedOn,first.result.page);
      assert.notEqual(again.result.page,first.result.page);
      await put([request,partial],Date.now()-1);
      await runFeed();
      assert.equal(await save(async cutoff=>({...await source(cutoff),refs:[sha('changed')]})),'created');
      assert.equal(rendered,2);
      await assert.rejects(client.query('UPDATE bo3_watch.account_reports SET data_page=page_id'));
    } finally {await client.end();}
    const {rows:[record]}=await sql`SELECT snapshot_text FROM bo3_watch.forecasts WHERE meeting=9501`.execute(db);
    const snapshot=JSON.parse(record.snapshot_text);
    assert.equal(snapshot.bindingIds[0],null);
    assert.equal(snapshot.rosterEvidence[0].players.length,5);
    assert.equal(snapshot.rosterEvidence[0].team,'5');
    assert.equal(snapshot.candidate,JSON.parse(rows[0].snapshot_text).candidate);
    assert.equal((await sql`SELECT 1 FROM expected_roster_catalogue_bindings WHERE provider_team_id=5`.execute(db)).rows.length,0);
    await put([row('9503','302',['5','2'])],Date.now());
    await runFeed();
    assert.equal((await refreshRoster(db,async()=>{throw Object.assign(Error('limited'),{code:'source_rate_limited'});})).status,'failed');
    assert.equal((await feed()).status,'idle');
  } finally {await close();}
});
