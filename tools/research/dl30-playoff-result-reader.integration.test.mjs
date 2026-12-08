import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {testDatabase} from '../../tests/helpers/postgres.ts';
import {example} from '../../tests/fixtures/dl30-playoff-series.mjs';
import {sql} from '../../packages/db/dist/index.js';
import {OpenDotaClient} from '../../packages/ingestion/dist/index.js';
import {reviewPlayoffInSnapshot} from './dl30-playoff-result-reader.mjs';

import {JournalResultService} from '../../apps/api/dist/modules/scenarios/journal-result-service.js';
import {collectPlayoffEvidence} from './collect-dl30-playoff-result.mjs';
import {buildValveIndex} from './dl30-valve-results.mjs';
import {leagueRosterOriginal} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const hash=text=>createHash('sha256').update(text).digest('hex');

test('registered fixture delivery: verified sources, atomic import, repeat delivery and isolated lineup correction',async()=>{
  assert(['127.0.0.1','localhost','[::1]'].includes(new URL(process.env.DATABASE_URL).hostname),'local test server required');
  const database=await testDatabase();
  const dir=await mkdtemp(join(tmpdir(),'dl30-playoff-test-'));
  try{
    assert.match(new URL(database.url).pathname,/^\/codex_ingest_[a-f0-9]{12}$/);
    const {db}=database,input=example('2024-12-09'),{slot,match,fetchedAt}=input;
    const owner=(await sql`INSERT INTO app_users(login,password_hash) VALUES ('synthetic-playoff',repeat('x',40)) RETURNING id`.execute(db)).rows[0].id;
    const review=tx=>reviewPlayoffInSnapshot(tx,owner,[input]).then(rows=>rows[0]);
    const read=()=>db.transaction().setIsolationLevel('repeatable read').execute(review);
    assert.equal((await read()).status,'pending');

    const data=JSON.stringify(match);
    const obs=JSON.stringify({data:match,source:{provider:'pandascore',endpoint:'/matches/'+slot,fetchedAt,payloadSha256:hash(data)}});
    const addReceipt=(text,digest)=>sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal)
      VALUES (${slot},${text},${digest},true)`.execute(db);
    let pandaRequests=0;
    const resultService=new JournalResultService(db,'synthetic-playoff-token',async url=>{
      assert.equal(url.pathname,'/matches/'+slot);pandaRequests++;return new Response(data);
    });
    const readIndex=()=>buildValveIndex(dir);
    assert.equal((await collectPlayoffEvidence(db,slot,{resultService,readIndex,syntheticOnly:true})).reason,'SCOPE_MAPPING_MISSING');
    assert.equal((await read()).reason,'SCOPE_MAPPING_MISSING');

    await sql`INSERT INTO leagues(id,opendota_league_id,name,tier) VALUES (70,20635,'Synthetic playoff','professional')`.execute(db);
    await sql`INSERT INTO teams(id,opendota_team_id,name) VALUES (11,10182357,'Synthetic A'),(12,8261500,'Synthetic B')`.execute(db);
    await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of) VALUES (70,11,12,'opendota','71',3)`.execute(db);
    const decisions=(await sql`INSERT INTO tournament_history_organizations(owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
      VALUES (${owner},128329,8261500,22557,repeat('a',64),ARRAY[51,52]),(${owner},134536,10182357,22557,repeat('b',64),ARRAY[51,52])
      RETURNING decision_id,panda_team_id::text`.execute(db)).rows.sort((a,b)=>Number(a.panda_team_id)-Number(b.panda_team_id));
    const member={fixtureId:slot,seriesId:'71',bestOf:3,startedAt:match.begin_at,endedAt:match.end_at};
    await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,
      low_org_decision,high_org_decision,opendota_league_id,revision,covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
      VALUES (${owner},4125,11243,22557,128329,134536,${decisions[0].decision_id},${decisions[1].decision_id},20635,1,
      ${match.begin_at},${match.end_at},false,${JSON.stringify([member])}::jsonb,'synthetic:playoff',repeat('c',64),${fetchedAt})`.execute(db);
    const details=new Map();
    const matches=input.canonical.maps.map(m=>{
      const teamA=m.radiantTeamId==='10182357',radiantWin=teamA?m.winner_a:!m.winner_a;
      details.set(m.id,{match_id:m.id,start_time:Date.parse(m.began)/1000,duration:2400,radiant_win:radiantWin,
        leagueid:20635,series_id:71,series_type:1,radiant_team_id:Number(m.radiantTeamId),dire_team_id:Number(m.direTeamId),
        radiant_team:{team_id:Number(m.radiantTeamId),name:'Synthetic radiant'},dire_team:{team_id:Number(m.direTeamId),name:'Synthetic dire'},
        picks_bans:null,players:m.lineup.map(([player_slot,account],i)=>({player_slot,hero_id:i+1,account_id:Number(account)}))});
      return {match_id:Number(m.id),winning_team_id:Number(radiantWin?m.radiantTeamId:m.direTeamId),duration:2400};
    });
    const graph=JSON.stringify({info:{league_id:20635},series_infos:[{series_id:71,series_type:1,team_id_1:10182357,team_id_2:8261500,
      start_time:details.get('51').start_time,match_ids:matches.map(m=>m.match_id)}],node_groups:[{node_groups:[],nodes:[
      {node_id:9,node_type:2,series_id:71,team_id_1:10182357,team_id_2:8261500,team_1_wins:2,team_2_wins:1,
        has_started:true,is_completed:true,matches}]}]});
    let clock=Date.parse(fetchedAt);
    const openDota=new OpenDotaClient({maxRequests:40},{now:()=>clock,sleep:async ms=>{clock+=ms;},fetch:async url=>{
      const map=details.get(url.pathname.split('/').at(-1));
      const payload=url.pathname==='/api/heroes'?Array.from({length:10},(_,i)=>({id:i+1,name:'synthetic_'+i,localized_name:'Synthetic '+i})):
        url.pathname==='/api/leagues'?[{leagueid:20635,name:'Synthetic playoff',tier:'professional'}]:map;
      assert(payload,'unexpected provider path');return new Response(JSON.stringify(payload));
    }});
    const collect=()=>collectPlayoffEvidence(db,slot,{resultService,readIndex,openDota,syntheticOnly:true});
    await assert.rejects(collectPlayoffEvidence(db,'1847966',{resultService,readIndex,openDota}),/outside registered/);
    assert.equal((await collect()).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
    assert.equal(openDota.requestsUsed,0);
    await writeFile(join(dir,hash(graph)+'.body'),graph);
    await writeFile(join(dir,'receipt-1-1.json'),JSON.stringify({kind:'graph',httpStatus:200,url:leagueRosterOriginal('20635'),
      bodySha256:hash(graph),fetchedAt:new Date(fetchedAt).toISOString()}));
    const firstClock=details.get('53').start_time;
    details.get('53').start_time=details.get('52').start_time;
    assert.notEqual((await collect()).status,'delivered');
    assert.equal((await sql`SELECT count(*)::int AS n FROM matches`.execute(db)).rows[0].n,0);
    details.get('53').start_time=firstClock;
    delete details.get('52').series_id;
    // Simulate a storage failure on the final map after two maps have been imported.
    await sql`ALTER TABLE matches ADD CONSTRAINT synthetic_last_map_unavailable CHECK (id<>53)`.execute(db);
    await assert.rejects(collect(),e=>e.constraint==='synthetic_last_map_unavailable');
    assert.equal((await sql`SELECT count(*)::int AS n FROM matches`.execute(db)).rows[0].n,0);
    await sql`ALTER TABLE matches DROP CONSTRAINT synthetic_last_map_unavailable`.execute(db);
    const delivered=await collect();
    assert.equal(delivered.status,'delivered',JSON.stringify(delivered));assert.equal(pandaRequests,1);
    const imported=delivered.maps.map(m=>m.outcomeReceiptId);
    const counts=async()=>(await sql`SELECT (SELECT count(*)::int FROM matches) AS maps,
      (SELECT count(*)::int FROM provider_ingest_receipts) AS map_receipts,
      (SELECT count(*)::int FROM journal_provider_result_receipts) AS series_receipts,
      (SELECT count(*)::int FROM match_field_observations WHERE field_name LIKE 'context.%') AS context`.execute(db)).rows[0];
    const initialCounts=await counts();
    // The importer keeps a received row and a validated row for each of the three maps.
    assert.deepEqual(initialCounts,{maps:3,map_receipts:6,series_receipts:1,context:6});
    assert.deepEqual(await collect(),delivered);
    assert.deepEqual(await counts(),initialCounts);
    await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      const first=await review(tx);
      assert.equal(first.status,'eligible',JSON.stringify(first));assert.equal(first.teamAWon,true);
      assert.equal(first.laterLineup,'unchanged');assert.deepEqual(first.mapIds,['51','52','53']);assert.deepEqual(first.mapReceipts,imported);
      const [missed]=await reviewPlayoffInSnapshot(tx,owner,[{slot,receipt:null,snapshot:null}]);
      assert.equal(missed.status,'no_forecast');assert.equal(missed.outcomeStatus,'verified');
      assert.equal(missed.teamAWon,undefined);
      await sql`UPDATE match_players SET source_account_id=111111 WHERE match_id=51 AND player_slot=0`.execute(db);
      assert.deepEqual(await review(tx),first);
    });
    assert.equal((await read()).status,'lineup_unverified');
    const malformed=JSON.parse(obs);malformed.data.games={};
    const badGames=JSON.stringify(malformed);
    await addReceipt(badGames,hash(badGames));assert.equal((await read()).reason,'SERIES_SOURCE_INVALID');
    await addReceipt(obs,'0'.repeat(64));assert.equal((await read()).reason,'INVALID_PROVIDER_RECEIPT');
  }finally{try{await database.close();}finally{await rm(dir,{recursive:true,force:true});}}
});
