import {createHash,randomBytes} from 'node:crypto';
import {expect,it} from 'vitest';
import {sql} from '@dota/db';
import {OpenDotaClient} from '@dota/ingestion';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {AuthService} from '../src/modules/auth/service.js';
import {collectQualifiers} from '../../worker/src/qualifier-worker.js';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {compareInput,seedCompare} from '../../../tests/helpers/compare.js';

it('collects only reviewed regional maps across overlapping periods and preserves the region in comparison',async()=>{
  const database=await testDatabase(),db=database.db;
  const app=await buildApp(readConfig({DATABASE_URL:database.url}),{db,logger:false});
  try{
    await seedCompare(db);
    const origin='http://localhost:5173',login='qualifier-regions',password=randomBytes(24).toString('hex');
    await new AuthService(db).provision(login,password);
    const session=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{login,password}});
    const cookies=session.headers['set-cookie'];
    const headers={origin,cookie:(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; '),
      'x-csrf-token':session.json().csrfToken};
    const path=(id:string)=>'/api/v1/upcoming/tournaments/'+id+'/closed-qualifier';
    const get=async(url:string)=>(await app.inject({method:'GET',url,headers})).json();
    const post=(url:string,payload:object)=>app.inject({method:'POST',url,headers,payload});
    expect((await get('/api/v1/upcoming/closed-qualifier-selections')).map((r:{id:string})=>r.id))
      .toEqual(expect.arrayContaining(['22193','22177','22178','22179','22180']));
    // Independent digest of the 86 stage/map/series/side tuples in the source packet.
    const tuples=await sql<{ids:string[]}>`SELECT ARRAY[m.tournament_id,m.match_id,m.series_id,m.radiant_team_id,m.dire_team_id]::text[] AS ids
      FROM closed_qualifier_selection_maps m JOIN closed_qualifier_selections r USING(tournament_id)
      WHERE r.source_sha='6fee12bb140951153d2f36ee9a3ecde432ae52dc481b294ff36d48a29ba66bc3' ORDER BY match_id`.execute(db);
    expect(createHash('sha256').update(JSON.stringify(tuples.rows.map(row=>row.ids))).digest('hex'))
      .toBe('b6e6cfc874c243b9e5eb8806caf482e691459f4cbe82260f15e1029d6d2c94ad');
    const china=path('22193'),west=path('22179'),mapId='9045856713';
    const {selection}=await get(west);
    expect(selection.mapCount).toBe(26);
    expect((await post(west+'/reviewed',{revision:'0'.repeat(64)})).statusCode).toBe(409);
    expect((await post(china+'/reviewed',{revision:selection.revision,ids:[mapId]})).statusCode).toBe(400);
    const wide={leagueId:'20359',label:'Synthetic wide period',bracketUrl:'https://example.test/bracket',
      fromAt:selection.fromAt,untilAt:selection.untilAt,exclusiveWindow:true};
    expect((await post(path('999999'),wide)).statusCode).toBe(409);
    const enable=(url:string)=>post(url+'/reviewed',{revision:selection.revision});
    const bound=await Promise.all([enable(china),enable(west),enable(west)]);
    expect(bound.map(r=>r.statusCode)).toEqual([200,200,200]);
    const [cn,we,repeat]=bound.map(r=>r.json().stage);
    expect(repeat.id).toBe(we.id);expect([cn.pending,we.pending]).toEqual([17,26]);
    const membership=await sql<{stage:string}>`SELECT stage_id AS stage FROM closed_qualifier_candidates WHERE match_id=${mapId}`.execute(db);
    expect(membership.rows).toEqual([{stage:we.id}]);
    // Run only the example map with synthetic detail replies; any window discovery is an error.
    await sql`UPDATE closed_qualifier_candidates SET next_check='infinity' WHERE match_id<>${mapId}`.execute(db);
    await sql`UPDATE closed_qualifier_stages SET next_scan=now()`.execute(db);
    const start=Date.parse('2026-10-15T10:02:59Z')/1000;
    let series='1154893',discoveries=0;
    const od=()=>new OpenDotaClient({attempts:1},{fetch:async()=>Response.json({match_id:mapId,leagueid:20359,
      radiant_team_id:10291652,dire_team_id:10164236,series_id:series,radiant_win:true,start_time:start,duration:1500,players:[]})});
    const tick=()=>collectQualifiers(db,od,'synthetic',{
      discover:async()=>{discoveries++;throw Error('Unexpected shared league discovery');},
      stratz:async()=>({sha:'a'.repeat(64),fetchedAt:new Date().toISOString(),map:{id:mapId,leagueId:20359,radiantTeamId:10291652,
        direTeamId:10164236,didRadiantWin:true,startDateTime:start,durationSeconds:1500,endDateTime:start+1500,players:[]}}),
    });
    expect(await tick()).toBe('source_conflict');
    await post(west+'/review',{stageId:we.id,matchId:mapId,action:'retry'});series='1154892';
    expect(await tick()).toBe('verified');expect(await tick()).toBe('idle');expect(discoveries).toBe(0);
    expect((await get(china)).stage.verified).toBe(0);
    const q={...compareInput(),fromAt:selection.fromAt,cutoffAt:selection.untilAt};
    await sql`UPDATE teams SET opendota_team_id=10291652 WHERE id=${q.teamAId}`.execute(db);
    const compare=async()=>(await post('/api/v1/teams/compare',q)).json().teamA.closedQualifierMaps;
    expect(await compare()).toMatchObject([{matchId:mapId,stage:selection.label,matchingPlayers:null}]);
    await post(west+'/disable',{stageId:we.id});
    expect(await compare()).toEqual([]);
  }finally{await app.close();await database.close();}
},90000);
