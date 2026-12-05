import {randomBytes} from 'node:crypto';
import {expect,it} from 'vitest';
import {OpenDotaClient} from '@dota/ingestion';
import {sql} from '@dota/db';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {AuthService} from '../src/modules/auth/service.js';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {seedCompare,compareInput} from '../../../tests/helpers/compare.js';
import {collectQualifiers} from '../../worker/src/qualifier-worker.js';

it('confirms one stage, verifies only agreeing maps, retries conflicts, deduplicates and removes a disabled scope from comparison',async()=>{
  const database=await testDatabase(),db=database.db;
  let stageCalls=0;
  const app=await buildApp(readConfig({DATABASE_URL:database.url,PANDASCORE_API_TOKEN:'synthetic-qualifier'}),{db,logger:false,
    pandascoreFetch:async url=>{
      stageCalls++;
      return Response.json({id:url.pathname.split('/').pop(),name:'Closed Qualifier',league:{name:'Example Slam'},
        serie:{season:'9',full_name:'Season 9'},videogame:{slug:'dota-2'},begin_at:'2024-01-03T00:00:00Z',end_at:'2024-01-02T00:00:00Z'});
    }});
  try{
    await seedCompare(db);
    const q=compareInput(),password=randomBytes(24).toString('hex');
    await sql`UPDATE teams SET opendota_team_id=91 WHERE id=${q.teamAId}`.execute(db);
    await new AuthService(db).provision('synthetic-qualifier',password);
    const origin='http://localhost:5173',login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{login:'synthetic-qualifier',password}});
    const cookies=login.headers['set-cookie'],cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');
    const headers={cookie,origin,'x-csrf-token':login.json().csrfToken};
    const post=async(url:string,payload:object)=>app.inject({method:'POST',url,headers,payload});
    const path='/api/v1/upcoming/tournaments/777/closed-qualifier';
    expect((await app.inject({method:'POST',url:path+'/check-brackets',payload:{}})).statusCode).toBe(401);
    const [first,second]=await Promise.all([post(path+'/suggest',{}),post(path+'/suggest',{})]);
    expect(first.json()).toMatchObject({status:'closed',period:null,candidates:[],catalogueFetchedAt:null});
    expect(second.json()).toEqual(first.json());expect(stageCalls).toBe(1);
    expect((await post(path+'/check-brackets',{})).json()).toMatchObject({finished:null,period:null,candidates:[]});
    expect(stageCalls).toBe(1);
    expect((await app.inject({method:'GET',url:path,headers})).json().stage).toBeNull();
    const binding={leagueId:'99',label:'Synthetic closed qualifier',bracketUrl:'https://example.test/bracket',exclusiveWindow:true,fromAt:q.fromAt,untilAt:q.cutoffAt};
    expect((await app.inject({method:'POST',url:path,payload:binding})).statusCode).toBe(401);
    expect((await post(path,{...binding,exclusiveWindow:false})).statusCode).toBe(400);
    const saved=await post(path,binding);expect(saved.statusCode).toBe(200);
    const stageId=saved.json().stage.id;
    expect((await post(path,binding)).json().stage.id).toBe(stageId);
    expect((await post(path.replace('777','778'),binding)).statusCode).toBe(409);
    const start=Date.parse('2024-01-02T10:00:00Z')/1000;
    const players=Array.from({length:10},(_,i)=>({steamAccountId:1000+i,playerSlot:i<5?i:i+123,isRadiant:i<5}));
    const sources={discover:async()=>({ids:['99001','99002'],sha:'1'.repeat(64)}),
      stratz:async(_db:typeof db,_token:string,id:string)=>({sha:'2'.repeat(64),fetchedAt:new Date().toISOString(),map:{id,leagueId:99,radiantTeamId:91,direTeamId:92,
        didRadiantWin:id==='99001',startDateTime:start,durationSeconds:1200,endDateTime:start+1200,players}})};
    const od=()=>new OpenDotaClient({maxRequests:2},{fetch:async url=>new Response(JSON.stringify({
      match_id:String(url).split('/').pop(),leagueid:99,radiant_team_id:91,dire_team_id:92,radiant_win:true,start_time:start,duration:1200,
      players:players.map(p=>({player_slot:p.playerSlot,account_id:p.steamAccountId})),
    }),{headers:{'content-type':'application/json'}})});
    const tick=()=>collectQualifiers(db,od,'test',sources);
    expect(await tick()).toBe('verified');expect(await tick()).toBe('source_conflict');expect(await tick()).toBe('idle');
    const status=(await app.inject({method:'GET',url:path,headers})).json().stage;
    expect(status).toMatchObject({verified:1,pending:0,issues:[{matchId:'99002',reason:'source_conflict'}]});
    const compared=async()=>(await post('/api/v1/teams/compare',q)).json().teamA;
    expect((await compared()).closedQualifierMaps).toMatchObject([{matchId:'99001',won:true,matchingPlayers:5}]);
    expect((await compared()).organization.nRaw).toBe(2);
    const playerHistory='/api/v1/players/'+q.lineupA[0]!.playerId+'/qualifier-history';
    expect((await app.inject({url:playerHistory})).statusCode).toBe(401);
    const history=()=>app.inject({url:playerHistory,headers});
    const response=await history();
    expect(response.statusCode).toBe(200);
    expect(response.json().stages).toMatchObject([{tournamentId:'777',leagueId:'99',maps:1,
      firstAt:'2024-01-02T10:00:00.000Z',lastAt:'2024-01-02T10:00:00.000Z',verificationSources:['stratz']}]);
    expect((await post(path+'/review',{stageId,matchId:'99002',action:'dismiss'})).json().stage.issues[0].reason).toBe('dismissed');
    await post(path+'/review',{stageId,matchId:'99002',action:'retry'});expect(await tick()).toBe('source_conflict');
    await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro)
      VALUES(99001,'2024-01-02T10:00:00Z',1200,true,true)`.execute(db);
    expect((await history()).json().stages).toEqual([]);
    await sql`DELETE FROM matches WHERE id=99001`.execute(db);
    await post(path+'/disable',{stageId});expect((await compared()).closedQualifierMaps).toEqual([]);
    expect((await history()).json().stages).toEqual([]);
  }finally{await app.close();await database.close();}
},90000);
