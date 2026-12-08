import {createHash} from 'node:crypto';
import {expect,test} from 'vitest';
import {sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {seedPredictionScenario} from '../../../tests/helpers/predictions.js';
import {seedCompletedBo3Maps} from '../../../tests/helpers/scheduled-result.js';
import {syntheticTargetMatch} from '../../../tests/helpers/schedule-target.js';
import {JournalResultService} from '../src/modules/scenarios/journal-result-service.js';
import {reviewMonitorResults,refreshMonitorResults} from '../../../tools/research/review-upcoming-bo3-results.mjs';

const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
test('reviews two synthetic tournaments against the actual first map and complete series, preserving frozen forecasts',async()=>{
  const {db,close}=await testDatabase();
  try{
    await seedPredictionScenario(db);
    const {rows:[owner]}=await sql<{id:string}>`INSERT INTO app_users(login,password_hash)
      VALUES('synthetic-monitor-owner',repeat('x',40)) RETURNING id`.execute(db);
    await sql`UPDATE teams SET opendota_team_id=CASE id WHEN 11 THEN 111 ELSE 222 END WHERE id IN (11,22)`.execute(db);
    await sql`INSERT INTO tournament_history_organizations(owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
      VALUES(${owner!.id},74,111,71,repeat('a',64),ARRAY[5,6]),(${owner!.id},75,222,71,repeat('b',64),ARRAY[7,8])`.execute(db);
    const clock=Math.floor(Date.now()/1000)-3600;
    const finals=new Map<string,object>();
    const addMaps:(()=>Promise<string>)[]=[];
    for(const i of [0,1]){
      const stage=String(71+i),edition=String(81+i),id=String(1001+i),seriesId=321+i;
      const start=clock+i*1800,iso=(seconds:number)=>new Date((start+seconds)*1000).toISOString();
      const native=await seedCompletedBo3Maps(db,i===1,{seriesId,matchId:String(4100+10*i),start});
      if(!i)await native.addSecondMap();
      addMaps.push(!i?native.addThirdMap:native.addSecondMap);
      const count=i?2:3;
      const scheduledAt=iso(5),source={fetchedAt:iso(-20),payloadSha256:'d'.repeat(64),
        endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20'};
      const teamIds=i?['75','74']:['74','75'];
      const m=syntheticTargetMatch({providerMatchId:id,tournament:{providerTournamentId:stage,name:'Synthetic stage'},
        eventSeries:{providerEventSeriesId:edition,name:'Synthetic edition'},scheduledAt,
        opponents:teamIds.map(providerTeamId=>({providerTeamId,name:null}))});
      const archive=JSON.stringify({source,data:[m]});
      const {rows:[schedule]}=await sql<{id:string}>`INSERT INTO upcoming_source_observations
        (cache_key,provider,source_endpoint,source_payload_sha256,source_fetched_at,recorded_at,snapshot_text,snapshot_sha256)
        VALUES('schedule','pandascore',${source.endpoint},${source.payloadSha256},${source.fetchedAt},${iso(-19)},${archive},${hash(archive)}) RETURNING id::text`.execute(db);
      const {rows:[ready]}=await sql<{id:string}>`INSERT INTO bo3_readiness_observations(schedule_observation_id,provider_match_id,
        provider_tournament_id,provider_edition_id,observed_at,scheduled_at,opponents) VALUES(${schedule!.id},${id},${stage},${edition},
        ${iso(-19)},${scheduledAt},${JSON.stringify(m.opponents)}::jsonb) RETURNING id::text`.execute(db);
      const five=(offset:number)=>Array.from({length:5},(_,j)=>({accountId:String(100001+offset+j)}));
      const body=JSON.stringify({format:'bo3-private-monitor-v1',model:'player-history-weighted-elo-bo3-v1',providerMatchId:id,
        stage,edition,teamIds,scheduledAt,readinessId:ready!.id,scheduleSource:source,teamA:five(i?5:0),teamB:five(i?0:5),candidate:0.75});
      await sql`INSERT INTO bo3_monitor_forecasts(provider_match_id,readiness_id,captured_at,deadline,snapshot_text,snapshot_sha256)
        VALUES(${id},${ready!.id},${iso(0)}::timestamptz - ${i?0:1} * interval '1 microsecond',${scheduledAt},${body},${hash(body)})`.execute(db);
      const end=iso((count-1)*10+1);
      const members=[{seriesId:String(seriesId),fixtureId:id,bestOf:3,startedAt:iso(0),endedAt:end}];
      await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,
        low_org_decision,high_org_decision,opendota_league_id,revision,covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
        SELECT ${owner!.id},72,${edition},${stage},74,75,a.decision_id,b.decision_id,77,1,${iso(0)},${end},false,
          ${JSON.stringify(members)}::jsonb,'synthetic:monitor',repeat('e',64),now()
        FROM tournament_history_organizations a,tournament_history_organizations b WHERE a.panda_team_id=74 AND b.panda_team_id=75`.execute(db);
      const games=Array.from({length:count},(_,j)=>({id:900+10*i+j,position:j+1,match_id:id,status:'finished',finished:true,
        forfeit:false,begin_at:iso(j*10),end_at:iso(j*10+1),winner:{id:!i&&!j?75:74,type:'Team'}}));
      finals.set(id,{id,name:'Synthetic series',videogame:{slug:'dota-2'},league_id:72,serie_id:edition,tournament_id:stage,
        status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,begin_at:iso(0),end_at:end,
        winner_id:74,winner_type:'Team',opponents:[75,74].map(id=>({type:'Team',opponent:{id,name:null}})),
        results:[{team_id:74,score:2},{team_id:75,score:count-2}],games:games.reverse()});
    }
    const before=(await sql`SELECT * FROM bo3_monitor_forecasts ORDER BY provider_match_id`.execute(db)).rows;
    const absent=await reviewMonitorResults(db);
    expect(absent.items.map(r=>r.status)).toEqual(['awaiting_result','awaiting_result']);
    expect(absent.metrics).toMatchObject({n:0,accuracy:null,brier:null});
    async function receipt(id:string,data:object,ago:number){
      const at=new Date(Date.now()-ago).toISOString();
      const obs=JSON.stringify({data,source:{provider:'pandascore',endpoint:'/matches/'+id,
        fetchedAt:at,payloadSha256:hash(JSON.stringify(data))}});
      await sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal,recorded_at)
        VALUES(${id},${obs},${hash(obs)},false,${at})`.execute(db);
    }
    // The provider can publish 'finished' before completing its game list.
    await receipt('1001',{...finals.get('1001'),games:[]},1200000);
    const service=new JournalResultService(db,'synthetic-token',async url=>{
      const data=finals.get(url.pathname.split('/').pop()!);expect(data).toBeDefined();
      return new Response(JSON.stringify(data));
    });
    expect(await refreshMonitorResults(db,service)).toBe(2);
    expect((await reviewMonitorResults(db)).items.map(r=>r.reason)).toEqual(['SERIES_MAP_MISSING','SERIES_MAP_MISSING']);
    for(const add of addMaps) await add();
    const reviewed=await reviewMonitorResults(db);
    expect(reviewed.items).toMatchObject([{id:'1001',stage:'71',status:'eligible',winnerTeamId:'74',score:[2,1]},
      {id:'1002',stage:'72',status:'late',winnerTeamId:'74',score:[0,2]}]);
    expect(reviewed.metrics).toMatchObject({n:1,correct:1,brier:0.0625});
    expect(await reviewMonitorResults(db)).toEqual(reviewed);
    expect(await refreshMonitorResults(db,service)).toBe(0);
    await receipt('1001',finals.get('1001')!,1200000);
    expect(await refreshMonitorResults(db,service)).toBe(0);
    await sql`UPDATE match_players SET source_account_id=12345678 WHERE match_id=4100 AND player_slot=0`.execute(db);
    const changed=await reviewMonitorResults(db);
    expect(changed.items[0].status).toBe('opening_unverified');
    expect(changed.metrics.n).toBe(0);
    await receipt('1001',{...finals.get('1001'),forfeit:true},0);
    const technical=await reviewMonitorResults(db);
    expect(technical.items[0]).toMatchObject({status:'unverified',reason:'SERIES_TECHNICAL_OR_ADVANTAGE'});
    expect(technical.metrics.n).toBe(0);
    expect((await sql`SELECT * FROM bo3_monitor_forecasts ORDER BY provider_match_id`.execute(db)).rows).toEqual(before);
  }finally{await close();}
},90000);
