import {test,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {sql,RosterCatalogueRepository} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {cycle} from '../../../tools/preparation/vps/cycle.mjs';
import {PreparationPreview} from '../src/modules/upcoming/preparation-preview';
import {sha,scope,five,team,anchors,fixture} from './stage-account-fixture';

test('worker validates numeric evidence before requesting roles and never creates owner links',async()=>{
 const temp=await testDatabase(),{db}=temp,owner=randomUUID();
 try{
  await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-stage',repeat('x',40))`.execute(db);
  await sql`INSERT INTO teams(id,name) VALUES(500,'Synthetic')`.execute(db);
  const old=[...anchors,...five.slice(3).map((_,i)=>({playerId:String(110+i),accountId:String(2010+i),providerPlayerId:String(810+i)}))];
  const verify=(p:typeof five[number])=>sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
    VALUES(${p.playerId},'opendota',${p.accountId},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
  for(const p of [...old,...five.slice(3)]){
   await sql`INSERT INTO players(id,nickname) VALUES(${p.playerId},${'Player '+p.playerId})`.execute(db);
   if(old.includes(p))await verify(p);
  }
  const now=new Date(Date.now()-1000).toISOString(),hash=sha('synthetic');
  const save=(id:string,players:typeof five)=>new RosterCatalogueRepository(db).save(owner,{requestId:randomUUID(),providerTeamId:id,teamId:'500',expectedRevision:0,
   players:players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,localPlayerId:p.playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null},
   {providerTeamId:id,teamId:'500',teamName:'Synthetic',revision:1,recordedAt:now,usable:true,
    players:players.map(p=>({...p,name:'Synthetic',proMaps:0,identityStatus:'verified' as const})),
    source:{provider:'local',fetchedAt:now,payloadSha256:hash,rosterFetchedAt:now,rosterSha256:hash}});
  await save('700',old);
  const snapshot=JSON.stringify({data:[team],source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:`/tournaments/${scope.tournamentId}/rosters`,
   fetchedAt:now,knownAt:null,payloadSha256:hash,attempts:1,rateLimitRemaining:null}});
  await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until) VALUES(${scope.tournamentId},1,now()+interval '1 hour')`.execute(db);
  const row=await sql<{id:string}>`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
   VALUES(${scope.tournamentId},1,'shared',${snapshot},${sha(snapshot)},${now}) RETURNING id::text`.execute(db);
  const inspect=()=>db.transaction().execute(tx=>new PreparationPreview(tx).inspect(owner,scope,row.rows[0]!.id));
  expect((await inspect()).reasons).toEqual(['account_link_missing']);
  const list=fixture(now),body=JSON.stringify(list);
  await sql`CREATE SCHEMA tournament_maps`.execute(db);
  await sql`CREATE TABLE tournament_maps.fixture(stage text,body text,digest text,league_id text,checked timestamptz)`.execute(db);
  await sql`CREATE VIEW tournament_maps.available AS SELECT * FROM tournament_maps.fixture`.execute(db);
  await sql`INSERT INTO tournament_maps.fixture VALUES(${scope.tournamentId},${body},${sha(body)},'5',${now})`.execute(db);
  // A local player row and the exact five on maps do not verify a Steam32 link.
  expect((await inspect()).reasons).toEqual(['account_link_missing']);
  await verify(five[3]!);
  expect((await inspect()).reasons).toEqual(['account_link_missing']);
  await verify(five[4]!);
  const result=await inspect();
  expect(result.basis).toBe('registered_five');
  expect(result.reasons).toEqual(['roles_missing']);
  expect(result.selection?.players.map(p=>p.accountId)).toEqual(five.map(p=>p.accountId));
  expect(result.proofs?.stageAccounts).toMatchObject({accounts:five.slice(3),receiptSha256:sha(body)});
  // Even an exact map match cannot override an operator's organization decision.
  await sql`INSERT INTO teams(id,name,opendota_team_id) VALUES(501,'Synthetic A',50),(502,'Synthetic B',51)`.execute(db);
  for(const {organization,league,revoked,blocked} of [
   {organization:50,league:5,revoked:false,blocked:false},
   {organization:51,league:5,revoked:false,blocked:true},
   {organization:50,league:6,revoked:false,blocked:true},
   {organization:50,league:5,revoked:true,blocked:true},
   {organization:50,league:null,revoked:false,blocked:false},
   {organization:51,league:null,revoked:false,blocked:true},
   {organization:50,league:null,revoked:true,blocked:true}
  ]){
   const rollback=new Error('discard synthetic decision');
   await expect(db.transaction().execute(async tx=>{
    if(league===null){
     await sql`INSERT INTO tournament_history_organizations(owner_user_id,tournament_id,panda_team_id,
      opendota_team_id,match_ids,roster_sha256,confirmed_at,revoked_at)
      VALUES(${owner},${scope.tournamentId},${scope.providerTeamId},${organization},
       ARRAY[9001,9002],${hash},${now},${revoked?now:null})`.execute(tx);
    }else{
     await sql`INSERT INTO stage_history_organizations(decision_id,owner_user_id,tournament_id,panda_team_id,
      opendota_team_id,league_id,match_ids,evidence_sha256,reviewed_at,roster_sha256,confirmed_at,revoked_at)
      VALUES(${randomUUID()},${owner},${scope.tournamentId},${scope.providerTeamId},${organization},${league},
       ARRAY[9001,9002],${hash},${now},${hash},${now},${revoked?now:null})`.execute(tx);
    }
    const checked=await new PreparationPreview(tx).inspect(owner,scope,row.rows[0]!.id);
    expect(checked.reasons).toEqual([blocked?'account_link_missing':'roles_missing']);
    expect(checked.basis).toBe(blocked?null:'registered_five');
    throw rollback;
   })).rejects.toBe(rollback);
  }
  await sql`UPDATE tournament_maps.fixture SET digest=${hash}`.execute(db);
  expect((await inspect()).reasons).toEqual(['account_link_missing']);
  const refreshed=JSON.stringify({...list,checkedAt:new Date().toISOString(),maps:[...list.maps].reverse()});
  await sql`UPDATE tournament_maps.fixture SET body=${refreshed},digest=${sha(refreshed)},checked=${JSON.parse(refreshed).checkedAt}`.execute(db);
  const again=await inspect();
  expect(again.proofs?.stageAccounts?.receiptSha256).toBe(sha(refreshed));
  expect(again.selection).toEqual(result.selection);
  // Exercise the real worker transaction with a synthetic page, then an archived role proof.
  await sql`CREATE SCHEMA schedule_feed; CREATE SCHEMA bo3_watch;
   CREATE TABLE schedule_feed.pages(id bigint,snapshot_text text,snapshot_sha256 text,fetched_at timestamptz,recorded_at timestamptz DEFAULT clock_timestamp());
   CREATE TABLE bo3_watch.rosters(stage bigint,body text,digest text,fetched_at timestamptz,recorded_at timestamptz DEFAULT clock_timestamp(),failure text)`.execute(db);
  const roster=JSON.parse(snapshot);
  const page=JSON.stringify({source:{...roster.source,endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20'},
   data:[{providerMatchId:'501',name:null,status:'not_started',scheduledAt:new Date(Date.now()+3600000).toISOString(),
    tournament:{providerTournamentId:scope.tournamentId,name:null},league:{providerLeagueId:'4',name:null},eventSeries:null,seriesBestOf:3,opponents:[]}]});
  await sql`INSERT INTO schedule_feed.pages(id,snapshot_text,snapshot_sha256,fetched_at) VALUES(1,${page},${sha(page)},${now})`.execute(db);
  const repeat=async()=>{
   await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
   return cycle(db,async()=>({...roster,source:{...roster.source,fetchedAt:new Date().toISOString()}}));
  };
  expect(await repeat()).toMatchObject({ready:0,saved:0,reasons:{roles_missing:1}});
  const accounts=five.map(p=>p.accountId);
  expect((await sql`SELECT accounts FROM preparation_authority.history_demand`.execute(db)).rows).toEqual([{accounts}]);
  const report={proof:{policy:'archive-exact-five-roles-v1',lineup:accounts.map((accountId,i)=>({accountId,rolePos:5-i})),
   sides:[1,2,3].map(i=>({mapId:String(i),startedAt:new Date(Date.now()-i*86400000).toISOString()}))}};
  await sql`INSERT INTO preparation_authority.history_coverage(accounts,checked_at,exact_maps,usable_maps,stable,report)
   VALUES(${JSON.stringify(accounts)}::jsonb,now(),3,3,true,${JSON.stringify(report)}::jsonb)`.execute(db);
  expect(await repeat()).toMatchObject({ready:1,saved:1});
  expect(await repeat()).toMatchObject({ready:1,saved:0});
  expect((await sql`SELECT evidence_text::jsonb->>'basis' AS basis FROM preparation_authority.validation_receipts`.execute(db)).rows)
   .toEqual([{basis:'registered_five'}]);
  expect((await sql`SELECT count(*)::int AS n FROM provider_player_links`.execute(db)).rows).toEqual([{n:5}]);
  await save('702',five.map((p,i)=>({...p,providerPlayerId:String(900+i)})));
  expect(await repeat()).toMatchObject({ready:0,saved:0,reasons:{account_link_missing:1}});
  expect((await sql`SELECT accounts FROM preparation_authority.history_demand`.execute(db)).rows).toHaveLength(0);
 }finally{await temp.close();}
},60000);
