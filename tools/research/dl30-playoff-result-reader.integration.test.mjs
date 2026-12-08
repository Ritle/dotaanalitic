import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {testDatabase} from '../../tests/helpers/postgres.ts';
import {example} from '../../tests/fixtures/dl30-playoff-series.mjs';
import {sql,MatchContextRepository} from '../../packages/db/dist/index.js';
import {IngestionService,OpenDotaClient} from '../../packages/ingestion/dist/index.js';
import {reviewPlayoffInSnapshot} from './dl30-playoff-result-reader.mjs';

const hash=text=>createHash('sha256').update(text).digest('hex');

test('disposable PostgreSQL: verified receipts, lineup conflicts and an isolated concurrent correction',async()=>{
  assert(['127.0.0.1','localhost','[::1]'].includes(new URL(process.env.DATABASE_URL).hostname),'local test server required');
  const database=await testDatabase();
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
    await addReceipt(obs,hash(obs));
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
    const context=new MatchContextRepository(db), imported=[];
    for(const m of input.canonical.maps){
      const teamA=m.radiantTeamId==='10182357';
      const map={match_id:m.id,start_time:Date.parse(m.began)/1000,duration:2400,radiant_win:teamA?m.winner_a:!m.winner_a,
        leagueid:20635,series_id:71,radiant_team_id:Number(m.radiantTeamId),dire_team_id:Number(m.direTeamId),
        radiant_team:{team_id:Number(m.radiantTeamId),name:'Synthetic radiant'},dire_team:{team_id:Number(m.direTeamId),name:'Synthetic dire'},
        picks_bans:null,players:m.lineup.map(([player_slot,account],i)=>({player_slot,hero_id:i+1,account_id:Number(account)}))};
      const client=new OpenDotaClient({}, {now:()=>Date.parse(fetchedAt),sleep:async()=>{},fetch:async url=>{
        const payload=url.pathname==='/api/heroes'?Array.from({length:10},(_,i)=>({id:i+1,name:'synthetic_'+i,localized_name:'Synthetic '+i})):
          url.pathname==='/api/leagues'?[{leagueid:20635,name:'Synthetic playoff',tier:'professional'}]:map;
        return new Response(JSON.stringify(payload));
      }});
      const result=await new IngestionService(db,client).ingest(m.id);
      assert(['accepted','partial'].includes(result.status));imported.push(result.receiptId);
      await sql`UPDATE matches SET map_number=${m.position} WHERE id=${m.id}`.execute(db);
      await context.append({matchId:m.id,fact:{field:'map_number',value:m.position},eventAt:null,knownAt:null,fetchedAt:new Date(fetchedAt).toISOString(),
        availability:'retrospective_fact',earliestStage:'post_match',provider:'pandascore-opendota',providerRecordId:m.id,
        evidenceRef:'sha256:'+hash(data),adapterVersion:'synthetic-playoff-v1',reviewState:'accepted'});
    }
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
  }finally{await database.close();}
});
