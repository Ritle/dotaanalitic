import {test,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {RosterCatalogueRepository} from '@dota/db';
import * as transport from '../src/modules/lineup-sync/transport';
import {AuthService} from '../src/modules/auth/service';
import {testDatabase} from '../../../tests/helpers/postgres';
import {sql} from '@dota/db';
import {publish,readOwnerTemplates,SyncConflict} from '../src/modules/lineup-sync/registry';
import type {Item} from '../src/modules/lineup-sync/snapshot';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';

test('private API, immutable reports, independent PCs and concurrent sends',async()=>{
  const temp=await testDatabase();
  const app=await buildApp(readConfig({DATABASE_URL:temp.url}),{db:temp.db,logger:false});
  try{
    expect((await app.inject({method:'GET',url:'/api/v1/lineup-sync'})).statusCode).toBe(401);
    await sql`CREATE TABLE IF NOT EXISTS research_artifacts(sha256 text PRIMARY KEY,body bytea NOT NULL,
      stored_at timestamptz NOT NULL DEFAULT clock_timestamp(),CHECK(sha256=encode(sha256(body),'hex')))`.execute(temp.db);
    const boundAt='2026-01-01T10:00:00.000Z';
    const send=(origin:string,rev:number)=>publish(temp.db,origin,async():Promise<Item[]>=>[{
      teamId:'303',providerTeamId:'22',bindingRevision:1,boundAt,roleRevision:rev,accounts:null,separateRoles:null,
      lineup:{providerTeamId:'22',bindingRevision:1,boundAt,roleRevision:rev,rosterSha256:'c'.repeat(64),
        rolesConfirmedAt:'2026-01-02T10:00:0'+rev+'.000Z',
        players:[1,2,3,4,5].map(role=>({role,accountId:String(role+rev*100),providerPlayerId:String(role+200)}))}}]);
    const both=await Promise.all([send('pc2',1),send('pc2',1)]);
    expect(both.flatMap(r=>r.published).filter(p=>p.changed)).toHaveLength(2);
    await send('pc2',2);
    await send('pc7',1);
    await expect(send('pc2',1)).rejects.toThrow(SyncConflict);
    expect((await send('pc2',2)).published.every(p=>!p.changed)).toBe(true);
    expect((await sql`SELECT sha256 FROM research_artifacts`.execute(temp.db)).rows).toHaveLength(12);
    await expect(readOwnerTemplates(temp.db)).rejects.toThrow('owner_templates_unavailable');
    const saved=await send('pc1',1);
    const general=saved.items[0]!;
    if(!('lineup' in general)||!general.lineup)throw new Error('missing test lineup');
    expect(await readOwnerTemplates(temp.db)).toEqual([general.lineup]);
    await publish(temp.db,'pc1',async()=>[{...general,lineup:null,roleRevision:2}]);
    expect(await readOwnerTemplates(temp.db)).toEqual([]);
  }finally{await app.close();await temp.close();}
},90000);

test('committed owner roles reach the registry through the running API without manual sync',async()=>{
  const temp=await testDatabase(),db=temp.db;
  const address='postgres://localhost/dota_registry';
  const config=readConfig({DATABASE_URL:temp.url,WEB_ORIGIN:'http://localhost:5173',RESEARCH_DATABASE_URL:address,
    LINEUP_SYNC_ORIGIN:'pc8',LINEUP_SYNC_DATABASE:new URL(temp.url).pathname.slice(1)});
  // Use only the temporary PostgreSQL schema. No SSH or external registry in this test.
  const tunnel=vi.spyOn(transport,'withRegistry').mockImplementation(async(_address,_dir,action)=>action(db));
  const app=await buildApp(config,{logger:false});
  try{
    await sql`CREATE TABLE IF NOT EXISTS research_artifacts(sha256 text PRIMARY KEY,body bytea NOT NULL,
      stored_at timestamptz NOT NULL DEFAULT clock_timestamp(),CHECK(sha256=encode(sha256(body),'hex')))`.execute(db);
    const password=randomUUID(),login='synthetic-sync';
    const owner=await new AuthService(db).provision(login,password);
    await sql`INSERT INTO teams(id,name) VALUES(600,'Synthetic')`.execute(db);
    const players=[1,2,3,4,5].map(i=>({playerId:String(100+i),providerPlayerId:String(200+i),accountId:String(300+i)}));
    for(const p of players){
      await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${p.playerId},'Synthetic',${p.accountId})`.execute(db);
      await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
        VALUES(${p.playerId},'opendota',${p.accountId},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
    }
    // A verified alternate account must not invalidate the explicitly selected account.
    await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
      VALUES(101,'opendota','401','verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
    const now=new Date().toISOString(),hash='a'.repeat(64);
    await new RosterCatalogueRepository(db).save(owner.id,{
      requestId:randomUUID(),providerTeamId:'500',teamId:'500',teamProvider:'pandascore',expectedRevision:0,
      players:players.map(({playerId,...p})=>({...p,localPlayerId:playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null
    },{providerTeamId:'500',teamId:'600',teamName:'Synthetic',revision:1,recordedAt:now,usable:true,
      players:players.map(p=>({...p,name:'Synthetic',identityStatus:'verified',proMaps:0})),
      source:{provider:'local',fetchedAt:now,payloadSha256:hash,rosterFetchedAt:now,rosterSha256:hash}});
    await app.listen({host:'127.0.0.1',port:0});
    const origin='http://localhost:5173';
    const auth=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{login,password}});
    const headers={origin,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; '),'x-csrf-token':auth.json().csrfToken};
    async function check(state:string,roleRevision:number){
      await vi.waitFor(async()=>{
        const response=await app.inject({method:'GET',url:'/api/v1/lineup-sync',headers});
        expect(response.json()).toMatchObject({state:'synced',items:[{state,roleRevision}]});
      },{timeout:8000,interval:250});
    }
    await check('accounts',0);
    for(const expectedRevision of [0,1]){
      // Saving locally must succeed even when the first delivery attempt is offline.
      if(expectedRevision===1)tunnel.mockRejectedValueOnce(new Error('synthetic registry outage'));
      const payload={requestId:randomUUID(),expectedRevision,confirmedByOwner:true,
        lineup:players.map((p,i)=>({playerId:p.playerId,rolePos:expectedRevision?5-i:i+1}))};
      const response=await app.inject({method:'POST',url:'/api/v1/teams/600/lineup-template',headers,payload});
      expect(response.statusCode).toBe(200);
      if(expectedRevision===1)await vi.waitFor(async()=>{
        const status=await app.inject({method:'GET',url:'/api/v1/lineup-sync',headers});
        expect(status.json().state).toBe('retry');
      },{timeout:3000,interval:100});
      await check('full',expectedRevision+1);
    }
    const entries=(await sql<{body:Buffer}>`SELECT body FROM research_artifacts ORDER BY stored_at`.execute(db)).rows
      .map(r=>JSON.parse(r.body.toString())).filter(r=>r.format==='shared-confirmed-lineups-v1');
    expect(entries).toHaveLength(3);
    expect(entries[2].lineups[0].players[0].accountId).toBe('305');
    expect(tunnel).toHaveBeenCalledTimes(4);
    const scoped=await app.inject({method:'POST',url:'/api/v1/teams/600/lineup-template',headers,payload:{
      requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
      scope:{tournamentId:'77',providerTeamId:'500',bindingRevision:1},lineup:players.map((p,i)=>({playerId:p.playerId,rolePos:i+1}))}});
    expect(scoped.statusCode,scoped.body).toBe(200);
    await vi.waitFor(async()=>{
      const state=await app.inject({url:'/api/v1/lineup-sync',headers});
      expect(state.json()).toMatchObject({state:'synced',items:expect.arrayContaining([
        {teamId:'600',providerTeamId:'500',bindingRevision:1,roleRevision:2,state:'full'},
        {teamId:'600',providerTeamId:'500',tournamentId:'77',bindingRevision:1,roleRevision:3,state:'full'}])});
    },{timeout:8000,interval:250});
    const stageReports=(await sql<{body:Buffer}>`SELECT body FROM research_artifacts ORDER BY stored_at`.execute(db)).rows
      .map(r=>JSON.parse(r.body.toString())).filter(r=>r.format==='shared-confirmed-lineups-v2');
    expect(stageReports.at(-1)).toMatchObject({lineups:[{tournamentId:'77',bindingRevision:1,roleRevision:3,players:[{role:1,accountId:'301',providerPlayerId:'201'},{role:2,accountId:'302',providerPlayerId:'202'},{role:3,accountId:'303',providerPlayerId:'203'},{role:4,accountId:'304',providerPlayerId:'204'},{role:5,accountId:'305',providerPlayerId:'205'}]}]});
    const general=await app.inject({url:'/api/v1/teams/600/lineup-template',headers});
    expect(general.json().current.revision).toBe(2);
    await app.close();
    const catalogue=new RosterCatalogueRepository(db),global=(await catalogue.latest(owner.id,'500'))!;
    expect(global.usable).toBe(true);
    await catalogue.save(owner.id,{
      requestId:randomUUID(),providerTeamId:'500',teamId:'500',teamProvider:'pandascore',expectedRevision:1,
      players:players.map(({playerId,...p})=>({...p,localPlayerId:playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null
    },{...global,revision:2,source:{...global.source,tournamentId:'77'}});
    expect((await catalogue.latest(owner.id,'500'))?.revision).toBe(1);
    expect((await catalogue.latest(owner.id,'500','77'))?.revision).toBe(2);
    expect(await catalogue.latest(owner.id,'500','88')).toBeNull();
    // The alternate account alone cannot verify the now-unverified selected account.
    await sql`DELETE FROM player_external_accounts WHERE external_account_id='301'`.execute(db);
    expect((await catalogue.latest(owner.id,'500'))?.usable).toBe(false);
  }finally{await app.close();tunnel.mockRestore();await temp.close();}
},90000);
