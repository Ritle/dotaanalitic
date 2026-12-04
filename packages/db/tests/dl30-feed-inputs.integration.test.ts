import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {expect,test} from 'vitest';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {ScheduleCacheRepository,sql} from '../dist/index.js';
import {syntheticTargetMatch} from '../../../tests/helpers/schedule-target.js';
import {collectFeedInputs} from '../../../tools/research/dl30-feed-inputs.mjs';
import {collectFeedScores} from '../../../tools/research/dl30-feed-scores.mjs';
import {collectSeriesResults} from '../../../tools/research/dl30-feed-results.mjs';
import {sha} from '../../../tools/research/research-inputs.mjs';

test('only fresh paired BO3s get a single pre-start receipt for the exact opponents',async()=>{
  const tmp=await testDatabase(),db=new pg.Client({connectionString:tmp.url});
  try{
    await db.connect();
    const ddl=(name:string)=>readFile(new URL('../../../tools/research/'+name,import.meta.url),'utf8');
    await db.query(await ddl('schedule-feed.sql'));
    await db.query(`CREATE SCHEMA operations_sync; CREATE TABLE operations_sync.receipts(
      revision bigint PRIMARY KEY,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()); INSERT INTO operations_sync.receipts(revision) VALUES(1)`);
    await db.query(await ddl('feed-bo3-table.sql'));
    await db.query(await ddl('feed-bo3-scores.sql'));
    await db.query(await ddl('feed-bo3-results.sql'));
    const match=syntheticTargetMatch({eventSeries:{providerEventSeriesId:'11243',name:null},tournament:{providerTournamentId:'22545',name:null}});
    const publish=async(data:typeof match[],age:number)=>{
      const fetchedAt=new Date(Date.now()-age).toISOString();
      const body=JSON.stringify({data,source:{provider:'pandascore',adapterVersion:'synthetic',attempts:1,rateLimitRemaining:null,
        endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',knownAt:null,fetchedAt,payloadSha256:'0'.repeat(64)}});
      await db.query('INSERT INTO schedule_feed.pages(fetched_at,snapshot_text,snapshot_sha256) VALUES($1,$2,$3)',[fetchedAt,body,sha(body)]);
    };
    const collect=()=>collectFeedInputs(db,()=>{throw Error('unexpected history read');},()=>{throw Error('unexpected registry read');});
    expect(await collect()).toMatchObject({reason:'SCHEDULE_MISSING',saved:0});
    await publish([match],310000);
    expect(await collect()).toMatchObject({reason:'SCHEDULE_SOURCE_STALE',saved:0});
    await publish([match,{...match,providerMatchId:'2',opponents:match.opponents.slice(0,1)},
      {...match,providerMatchId:'3',scheduledAt:new Date(Date.now()-10000).toISOString()},{...match,providerMatchId:'4',seriesBestOf:5}],1000);
    // A revision committed after BEGIN but before the first SELECT is visible in PostgreSQL.
    const racingSync={query:async(statement:string,params?:unknown[])=>{
      const result=await db.query(statement,params);
      if(statement.startsWith('BEGIN'))await sql`INSERT INTO operations_sync.receipts(revision) VALUES(2)`.execute(tmp.db);
      return result;
    }};
    expect(await collectFeedInputs(racingSync,()=>{throw Error('unexpected history read');})).toMatchObject({pairs:1,saved:1,failed:[]});
    expect((await db.query(`SELECT i.cutoff>=r.recorded_at AS available FROM schedule_feed.bo3_inputs i
      JOIN operations_sync.receipts r ON r.revision=i.revision`)).rows).toEqual([{available:true}]);
    const query='SELECT body,sha256,prepared_at<scheduled_at AS timely FROM schedule_feed.bo3_inputs ORDER BY team_high';
    const {rows:[first]}=await db.query(query);
    expect(first.timely).toBe(true);
    expect(sha(first.body)).toBe(first.sha256);
    expect(JSON.parse(first.body)).toMatchObject({reason:'TOURNAMENT_ROSTER_MISSING',status:'unavailable',forecastIssued:false,operationalRevision:'2'});
    const earlierStart=new Date(Date.now()+2000).toISOString();
    await publish([{...match,scheduledAt:earlierStart}],0);
    const interrupted={query:(statement:string,params?:unknown[])=>{
      if(statement.startsWith('INSERT INTO schedule_feed.bo3_score_witnesses'))throw Error('interrupted after score commit');
      return db.query(statement,params);
    }};
    await expect(collectFeedScores(interrupted)).rejects.toThrow('interrupted after score commit');
    await db.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp()))+0.02)',[earlierStart]);
    expect(await collectFeedScores(db)).toEqual({scored:0,skipped:0,witnessed:1,failed:[]});
    const {rows:[journal]}=await db.query(`SELECT s.body::jsonb AS score,w.observed_at>=s.written_at AS witnessed,
      w.observed_at<s.start_deadline AS timely,s.written_at<s.start_deadline AS written_before_start
      FROM schedule_feed.bo3_research_scores s JOIN schedule_feed.bo3_score_witnesses w ON w.score_id=s.id`);
    expect(journal).toMatchObject({witnessed:true,timely:false,written_before_start:true,score:{inputSha256:first.sha256,reasons:['TOURNAMENT_ROSTER_MISSING'],
      status:'skipped',researchTeamAWinProbability:null}});
    await publish([{...match,opponents:[...match.opponents].reverse()}],500);
    expect(await collect()).toMatchObject({saved:0,existing:1});
    expect((await db.query(query)).rows).toEqual([first]);
    expect(await collectFeedScores(db)).toEqual({scored:0,skipped:0,witnessed:0,failed:[]});
    await publish([{...match,opponents:[match.opponents[0]!,{providerTeamId:'76',name:null}]}],0);
    expect(await collect()).toMatchObject({saved:1,existing:0});
    expect((await db.query(query)).rows).toHaveLength(2);
    // Replace the opponent after the pending input is read but before its score is inserted.
    const redrawn={query:async(statement:string,params?:unknown[])=>{
      const result=await db.query(statement,params);
      if(statement.startsWith('SELECT i.meeting_id')){
        expect(result.rowCount).toBe(1);
        await publish([{...match,opponents:[match.opponents[0]!,{providerTeamId:'77',name:null}]}],0);
      }
      return result;
    }};
    expect(await collectFeedScores(redrawn)).toEqual({scored:0,skipped:0,witnessed:0,failed:[]});
    await expect(db.query('UPDATE schedule_feed.bo3_research_scores SET body=body')).rejects.toThrow();
    await expect(db.query('TRUNCATE schedule_feed.bo3_score_witnesses')).rejects.toThrow();
    // Both rosters exist. A future owner decision must not shadow the missing binding.
    const roster=new ScheduleCacheRepository(tmp.db),sourceKey='tournament:22545';
    await roster.publish(sourceKey,(await roster.claim(sourceKey))!,{
      source:{provider:'pandascore',adapterVersion:'synthetic',attempts:1,rateLimitRemaining:null,
        endpoint:'/tournaments/22545/rosters',knownAt:null,fetchedAt:new Date().toISOString(),payloadSha256:'0'.repeat(64)},
      data:match.opponents.map(team=>({...team,players:[{providerPlayerId:team.providerTeamId,name:null}]}))
    },true);
    await db.query("INSERT INTO teams(id,name) VALUES(1,'Synthetic')");
    const owner=await db.query("INSERT INTO app_users(login,password_hash) VALUES('synthetic-feed',repeat('x',40)) RETURNING id");
    await db.query(`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,team_id,revision,
      recorded_at,request,binding) VALUES($1,gen_random_uuid(),74,1,1,clock_timestamp()+interval '1 hour','{}','{"usable":false}')`,[owner.rows[0].id]);
    await publish([{...match,providerMatchId:'5'}],0);
    expect(await collect()).toMatchObject({saved:0,failed:[{meetingId:'5'}]});
    expect((await db.query(query)).rows).toHaveLength(2);
    const retry=await collectFeedInputs(db,()=>{throw Error('unexpected history read');},async()=>null);
    expect(retry).toMatchObject({saved:1,failed:[]});
    const {rows:[missing]}=await db.query('SELECT body::jsonb AS input FROM schedule_feed.bo3_inputs WHERE meeting_id=5');
    expect(missing.input).toMatchObject({reason:'LINEUP_UNCONFIRMED',reserveStatus:'no_eligible_publication'});
    const imminent={...match,providerMatchId:'6',scheduledAt:new Date(Date.now()+3000).toISOString()};
    await publish([imminent],0);
    const tooLate=await collectFeedInputs(db,()=>{throw Error('unexpected history read');},async()=>{
      await db.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp()))+0.02)',[imminent.scheduledAt]);
      return null;
    });
    expect(tooLate).toMatchObject({pairs:1,saved:0,expired:1,failed:[]});
    expect((await db.query('SELECT 1 FROM schedule_feed.bo3_inputs WHERE meeting_id=6')).rowCount).toBe(0);
    await expect(db.query('UPDATE schedule_feed.bo3_inputs SET body=body')).rejects.toThrow();
    await expect(db.query('TRUNCATE schedule_feed.bo3_inputs')).rejects.toThrow();
    const source={provider:'pandascore',endpoint:'/tournaments/22545/matches?sort=id&per_page=100&page=1',
      fetchedAt:new Date().toISOString(),payloadSha256:'0'.repeat(64)};
    const page=(data:unknown[])=>async()=>({data,source});
    expect(await collectSeriesResults(db,page([]))).toMatchObject({revisions:1,verified:0});
    expect(await collectSeriesResults(db,page([]))).toMatchObject({revisions:0});
    const changed=[{id:journal.score.meetingId,number_of_games:5}];
    expect(await collectSeriesResults(db,page(changed))).toMatchObject({revisions:1});
    expect(await collectSeriesResults(db,page([]))).toMatchObject({revisions:1});
    await expect(collectSeriesResults(db,async()=>{throw Error('offline');})).rejects.toThrow('offline');
    const receipts=await db.query('SELECT evidence_text,evidence_sha256 FROM schedule_feed.bo3_result_revisions ORDER BY id');
    expect(receipts.rowCount).toBe(3);
    for(const receipt of receipts.rows)expect(sha(receipt.evidence_text)).toBe(receipt.evidence_sha256);
    await expect(db.query('DELETE FROM schedule_feed.bo3_result_revisions')).rejects.toThrow();

    // A missing schedule page creates another revision. Restoring it should reuse the accepted receipt.
    const later={...match,providerMatchId:'42',opponents:[
      {providerTeamId:'1647',name:'Synthetic A'},{providerTeamId:'1654',name:'Synthetic B'}]};
    await publish([later],0);
    expect(await collectFeedInputs(db,()=>{throw Error('unexpected history read');},async()=>null)).toMatchObject({saved:1});
    expect(await collectFeedScores(db)).toMatchObject({skipped:1});
    const start='2020-01-01T10:00:00.000Z',end='2020-01-01T12:00:00.000Z';
    const finished={id:42,tournament_id:22545,serie_id:11243,videogame:{slug:'dota-2'},name:'Synthetic',
      status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,
      begin_at:start,end_at:end,winner_id:1647,winner_type:'Team',
      results:[{team_id:1647,score:2},{team_id:1654,score:0}],
      opponents:later.opponents.map(t=>({type:'Team',opponent:{id:t.providerTeamId,name:t.name}})),
      games:[1,2].map(position=>({id:40+position,match_id:42,position,status:'finished',finished:true,forfeit:false,
        length:2400,begin_at:position===1?start:'2020-01-01T11:00:00Z',end_at:position===1?'2020-01-01T10:40:00Z':end,
        winner:{id:1647,type:'Team'}}))};
    const teams=['2163','2586976'];
    const loadIndex=async()=>({graph:{fetchedAt:end},nodes:[{seriesId:'9',complete:true,firstMapBound:true,teams,start,
      matches:['51','52'].map(id=>({id,winner:'2163',duration:2400})),details:[]}]});
    let requests=0;
    const clock=async()=>{requests++;return {provider:'opendota',league:'20635',id:'51',teams,winner:'2163',
      start,duration:2400,fetchedAt:end,sha256:'c'.repeat(64),
      lineup:[0,1,2,3,4,128,129,130,131,132].map(slot=>[slot,String(slot+100)])};};
    const running={...finished,status:'running',end_at:null,winner_id:null,winner_type:null,games:finished.games.slice(0,1)};
    const partialIndex=async()=>{const index=await loadIndex();index.nodes[0]!.complete=false;index.nodes[0]!.matches.pop();return index;};
    const during=()=>collectSeriesResults(db,page([running]),partialIndex,clock);
    expect(await during()).toMatchObject({corroborated:0,verified:0,revisions:1});
    expect(await during()).toMatchObject({revisions:0});
    const early=await db.query(`SELECT link_text::jsonb AS link FROM schedule_feed.bo3_result_revisions
      WHERE score_id=(SELECT id FROM schedule_feed.bo3_research_scores WHERE meeting_id=42) ORDER BY id DESC LIMIT 1`);
    expect(early.rows[0].link).toMatchObject({status:'unresolved',runningFirstMap:{state:'first_map_detail_pending'},
      lineups:{status:'expected_unavailable'}});
    expect(requests).toBe(0);
    expect(early.rows[0].link).not.toHaveProperty('correct');
    const restore=()=>collectSeriesResults(db,page([finished]),loadIndex,clock);
    expect(await restore()).toMatchObject({corroborated:1});
    expect(await restore()).toMatchObject({revisions:0});
    await collectSeriesResults(db,page([]),loadIndex,clock);
    expect(await restore()).toMatchObject({corroborated:1,revisions:1});
    expect(requests).toBe(1);
    const saved=await db.query(`SELECT r.link_text::jsonb AS link,r.evidence_text::jsonb AS evidence
      FROM schedule_feed.bo3_result_revisions r JOIN schedule_feed.bo3_research_scores s ON s.id=r.score_id
      WHERE s.meeting_id=42 ORDER BY r.id DESC LIMIT 1`);
    expect(saved.rows[0]).toMatchObject({link:{valveState:'corroborated',correct:null,lineups:{status:'expected_unavailable'}},
      evidence:{lineupPolicy:'first-map-accounts-v1'}});
  }finally{await db.end();await tmp.close();}
},60000);
