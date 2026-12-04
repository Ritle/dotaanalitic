import {randomBytes, randomUUID} from 'node:crypto';
import {expect, test, vi} from 'vitest';
import {sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {seedPredictionScenario} from '../../../tests/helpers/predictions.js';
import {seedCompletedBo3Maps} from '../../../tests/helpers/scheduled-result.js';
import {publishTargetSchedule, syntheticTargetMatch} from '../../../tests/helpers/schedule-target.js';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {AuthService} from '../src/modules/auth/service.js';

test.each([2, 3])('refresh and reread a %i-map BO3 without a first-map target or forecast', async count => {
  const database = await testDatabase(), {db} = database;
  const transport = vi.fn();
  const app = await buildApp(readConfig({DATABASE_URL: database.url, PANDASCORE_API_TOKEN: 'synthetic-token'}),
    {db, logger: false, pandascoreFetch: transport});
  try {
    const password = randomBytes(24).toString('base64url');
    const owner = (await new AuthService(db).provision('synthetic-series-owner', password)).id;
    const login = await app.inject({method:'POST', url:'/api/v1/auth/login', headers:{origin:'http://localhost:5173'},
      payload:{login:'synthetic-series-owner', password}});
    const cookies = login.headers['set-cookie'];
    const cookie = (Array.isArray(cookies) ? cookies : [cookies!]).map(c => c.split(';')[0]).join('; ');
    const headers = {cookie, origin:'http://localhost:5173', 'x-csrf-token':login.json().csrfToken};
    const researchUrl='/api/v1/forecast-journal/research-bo3';
    expect((await app.inject({url:researchUrl})).statusCode).toBe(401);
    const unconfigured=await app.inject({url:researchUrl,headers:{cookie}});
    expect(unconfigured.json()).toEqual({status:'unavailable',reason:'not_configured'});
    expect(unconfigured.headers['cache-control']).toBe('no-store');
    await seedPredictionScenario(db);
    await sql`UPDATE teams SET opendota_team_id=CASE id WHEN 11 THEN 111 ELSE 222 END WHERE id IN (11,22)`.execute(db);
    const meeting = syntheticTargetMatch({eventSeries:{providerEventSeriesId:'73', name:'Synthetic edition'}});
    await publishTargetSchedule(db,[meeting]);
    const id = meeting.providerMatchId;
    const attempt = await app.inject({method:'POST',url:'/api/v1/upcoming/'+id+'/series-forecast/attempts',headers,
      payload:{requestId: randomUUID(),baseRevision:0}});
    expect(attempt.statusCode).toBe(200);

    const maps = await seedCompletedBo3Maps(db, count===2);
    const iso = (offset:number) => new Date((maps.start+offset)*1000).toISOString();
    const end = iso((count-1)*10+1);
    await sql`INSERT INTO tournament_history_organizations(owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
      VALUES (${owner},74,111,71,repeat('a',64),ARRAY[5,6]),(${owner},75,222,71,repeat('b',64),ARRAY[7,8])`.execute(db);
    const members = [{seriesId:'321',fixtureId:count===2?id:null,bestOf:3,startedAt:iso(0),endedAt:end}];
    await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,
      low_org_decision,high_org_decision,opendota_league_id,revision,covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
      SELECT ${owner},72,73,71,74,75,a.decision_id,b.decision_id,77,1,${iso(0)},${end},${count===3},
        ${JSON.stringify(members)}::jsonb,'synthetic:series',repeat('c',64),now()
      FROM tournament_history_organizations a,tournament_history_organizations b
      WHERE a.owner_user_id=${owner} AND b.owner_user_id=${owner} AND a.panda_team_id=74 AND b.panda_team_id=75`.execute(db);
    const games = Array.from({length:count}, (_,i)=>({id:100+i,match_id:id,position:i+1,status:'finished',finished:true,forfeit:false,
      begin_at:iso(i*10),end_at:iso(i*10+1),winner:{type:'Team',id:count===3&&i===0?75:74}}));
    const data = {id,name:'Synthetic BO3',videogame:{slug:'dota-2'},league_id:72,serie_id:73,tournament_id:71,
      status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,begin_at:iso(0),end_at:end,
      winner_id:74,winner_type:'Team',opponents:[75,74].map(id=>({type:'Team',opponent:{id,name:null}})),
      results:[{team_id:74,score:2},{team_id:75,score:count-2}],games};
    transport.mockImplementation(async()=>new Response(JSON.stringify(data)));
    const journal = '/api/v1/forecast-journal/series';
    const check = async () => {
      const response=await app.inject({method:'POST',url:journal+'/'+id+'/result/refresh',headers,payload:{}});
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const row = async () => (await app.inject({url:journal,headers:{cookie}})).json().items[0];
    const history = async (suffix='') => {
      const response=await app.inject({url:journal+'/'+id+'/result/history'+suffix,headers:{cookie}});
      expect(response.statusCode).toBe(200);
      return response.json().items;
    };
    expect(await history()).toEqual([]);
    const [initial,duplicate]=await Promise.all([check(),check()]);
    expect(initial).toMatchObject({state:'provider',scoreA:2,scoreB:count-2,reason:'SERIES_MAP_MISSING'});
    expect(initial.mapNumber).toBe(count===2?2:undefined);
    expect(duplicate).toEqual(initial);
    expect(await history()).toMatchObject([{revision:1,attemptRevision:1,result:initial}]);
    const ids = [maps.matchId, await maps.addSecondMap()];
    if(count===3) ids.push(await maps.addThirdMap());
    const verified = await check();
    expect(verified).toMatchObject({state:'verified',seriesId:'321',bindingBasis:count===2?'direct':'inventory',
      pairReviewId:expect.any(String),maps:ids.map((matchId,i)=>({matchId,providerGameId:String(100+i)}))});
    expect((await row()).result).toEqual(verified);
    const priorVersions=await history();
    expect(priorVersions).toMatchObject([{revision:2,result:verified},{revision:1,result:initial}]);
    // Re-fetching identical provider bytes creates a different receipt but no new decision.
    await sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal)
      SELECT provider_match_id,observation_text,observation_sha256,terminal FROM journal_provider_result_receipts WHERE id=${verified.receiptId}`.execute(db);
    const repeated=await check();
    expect(repeated.receiptId).not.toBe(verified.receiptId);
    expect(repeated).toEqual({...verified,receiptId:repeated.receiptId});
    expect(await history()).toEqual(priorVersions);
    await maps.ingest(count===3);
    const corrected = await row();
    expect(corrected.result).toMatchObject({state:'provider',scoreA:2,scoreB:count-2});
    expect(corrected.result.maps).toBeUndefined();
    expect(corrected.snapshot).toEqual(attempt.json().snapshot);
    expect(corrected.countsInMetrics).toBe(false);
    expect(await history()).toEqual(priorVersions);
    expect(await check()).toEqual(corrected.result);
    expect(await history()).toMatchObject([{revision:3,result:corrected.result},...priorVersions]);
    expect(await history('?beforeRevision=3')).toEqual(priorVersions);
    expect((await app.inject({url:journal+'/'+id+'/result/history?beforeRevision=0',headers:{cookie}})).statusCode).toBe(400);
    await expect(sql`DELETE FROM bo3_result_decisions WHERE revision=1`.execute(db)).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
    expect((await sql`SELECT 1 FROM v1_runtime_snapshots UNION ALL SELECT 1 FROM v1_schedule_targets`.execute(db)).rows).toEqual([]);
  } finally {
    await app.close();
    await database.close();
  }
}, 90000);
