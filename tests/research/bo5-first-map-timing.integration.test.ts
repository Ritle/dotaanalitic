import {afterAll,beforeAll,expect,it} from 'vitest';
import {testDatabase} from '../helpers/postgres.js';
import {sql} from '../../packages/db/dist/index.js';
import {createHash,randomUUID} from 'node:crypto';
import {auditTiming,readArchiveLineupCoverage,readDatabaseTiming,readObservations,report} from '../../tools/research/bo5-first-map-timing.mjs';

let database:Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{database=await testDatabase();},120000);
afterAll(async()=>{await database?.close();},60000);

it('reads immutable worker records at microsecond precision, including records outside the clock catalogue',async()=>{
  const {db,url}=database,sha='a'.repeat(64);
  const clock={matchId:'12',stage:'4',teams:['8','9'],firstMap:'101',firstMapAt:'2026-01-01T12:00:00Z'};
  const catalogue={format:'bo5-bound-map-clocks-v1',rows:[clock,{...clock,matchId:'13'}],
    archiveReceipt:{matchId:'12',bracketFetched:'2026-01-02T00:00:00Z',providerFirstMapAt:clock.firstMapAt}};
  const empty=await readObservations(url);
  expect(empty).toEqual({availability:'available',rows:[]});
  expect(report(catalogue,empty).rows[0].status).toBe('no_observation');
  for(const [id,recorded] of [['12','11:59:59.999999'],['13','12:00:00.000000'],['14','11:55:00.000001']]){
    await sql`INSERT INTO bo5_final_watches(match_id,tournament_id,eligible,announced_ids,schedule_sha,schedule_fetched_at)
      VALUES (${id},4,true,'[]',${sha},'2025-12-30')`.execute(db);
    await sql`INSERT INTO bo5_finalist_observations(match_id,tournament_id,upper_match_id,lower_match_id,upper_team_id,
      lower_team_id,scheduled_at,schedule_sha,bracket_endpoint,bracket_sha,bracket_evidence,bracket_fetched_at,recorded_at)
      VALUES (${id},4,2,3,9,8,'2026-01-01T13:00Z',${sha},'/synthetic',${sha},'{}','2026-01-01T11:54Z',
      ${'2026-01-01T'+recorded+'Z'})`.execute(db);
  }
  const result=report(catalogue,await readObservations(url));
  expect(result.rows.map(r=>[r.status,r.marginUs])).toEqual([['before_first_map','1'],['late','0'],['clock_unverified',null]]);
  expect(result.counts.recordedPairs).toBe(3);
  expect(result.rows[0].pair.teams).toEqual(['9','8']);
});

it('classifies receipts as soon as each side arrives and preserves archive timing rules',async()=>{
  const {db,url}=database;
  const empty=await readDatabaseTiming(url);
  expect(empty).toMatchObject({availability:'available',counts:{verifiedClocks:0,beforeFirstMap:0}});
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const sha='a'.repeat(64);
  // The archived Singapore Major opening was 06:49:57 UTC, ahead of the 07:00 schedule.
  // Observations are synthetic and cover both sides of that exact cutoff.
  const firstMapAt='2021-04-04T06:49:57Z';
  const scheduled='2021-04-04T07:00:00Z',fetched='2021-04-04T06:45:00Z';
  const pair=async(matchId:string,recorded:string)=>{
    await sql`INSERT INTO bo5_final_watches(match_id,tournament_id,eligible,announced_ids,schedule_sha,schedule_fetched_at)
      VALUES (${matchId},4,true,'[]',${sha},'2021-04-04T05:00Z')`.execute(db);
    await sql`INSERT INTO bo5_finalist_observations(match_id,tournament_id,upper_match_id,lower_match_id,upper_team_id,
      lower_team_id,scheduled_at,schedule_sha,bracket_endpoint,bracket_sha,bracket_evidence,bracket_fetched_at,recorded_at)
      VALUES (${matchId},4,2,3,9,8,${scheduled},${sha},'/synthetic',${sha},'{}',${fetched},${recorded})`.execute(db);
  };
  const clock=async(matchId:string,stageId='4',teams:unknown=['8','9'])=>{
    const scopeText=JSON.stringify({fixture:{matchId,stageId,editionId:'3'}});
    const scopeSha=hash(scopeText);
    const evidence=JSON.stringify({format:'bo5-final-clock-input-v1',scopeSha,panda:{match:matchId,stage:stageId,edition:'3',teams}});
    const firstMap='100'+matchId;
    await sql`INSERT INTO bo5_final_clock_checks(match_id,lease,next_check_at)
      VALUES (${matchId},${randomUUID()},'infinity')`.execute(db);
    await sql`INSERT INTO bo5_final_clocks(match_id,edition_id,first_map_id,first_map_at,native_series_id,
      scope_text,scope_sha,evidence_text,evidence_sha,recorded_at)
      VALUES (${matchId},3,${firstMap},${firstMapAt},${matchId},
        ${scopeText},${scopeSha},${evidence},${hash(evidence)},'2021-04-04T08:00Z')`.execute(db);
  };

  await pair('21','2021-04-04T06:49:56.999999Z');
  await clock('22');
  const pending=await readDatabaseTiming(url);
  const snapshot=(result:Awaited<ReturnType<typeof readDatabaseTiming>>)=>result.rows.filter(r=>Number(r.matchId)>=21)
    .map(r=>[r.matchId,r.status,r.marginUs,r.eligible]);
  expect(snapshot(pending)).toEqual([['21','clock_unverified',null,false],['22','no_observation',null,false]]);

  await clock('21');
  await pair('22',firstMapAt);
  await pair('23','2021-04-04T06:55:00Z');
  await clock('23');
  await pair('24','2021-04-04T06:48:00Z');
  await pair('25','2021-04-04T06:48:00Z');
  await clock('25','5');
  await pair('26','2021-04-04T06:48:00Z');
  await clock('26','4',['8','10']);
  await pair('27','2021-04-04T06:48:00Z');
  await clock('27','4','unknown');
  const result=await readDatabaseTiming(url);
  expect(snapshot(result)).toEqual([
    ['21','before_first_map','1',true],['22','late','0',false],['23','late','-303000000',false],
    ['24','clock_unverified',null,false],['25','identity_conflict',null,false],
    ['26','identity_conflict',null,false],['27','identity_unverified',null,false],
  ]);
  expect(result.counts).toMatchObject({verifiedClocks:6,beforeFirstMap:1,late:2,identityConflict:2,identityUnverified:1});
  const earlier=result.rows.find(r=>r.matchId==='21');
  expect(earlier).toMatchObject({recorded:'2021-04-04T06:49:56.999999Z',clockRecordedAt:'2021-04-04T08:00:00.000000Z'});
  expect(auditTiming(earlier,{...earlier,teams:[...earlier.teams].reverse()})).toEqual({status:earlier.status,marginUs:earlier.marginUs});
  const audit=async()=> (await readDatabaseTiming(url,{lineups:true})).rows.find(r=>r.matchId==='21').lineups;
  const status=async()=> (await audit()).teams.map(t=>t.status);
  expect(await status()).toEqual(['roster_missing','roster_missing']);
  const source={provider:'pandascore',adapterVersion:'synthetic',endpoint:'/tournaments/4/rosters',
    fetchedAt:'2021-04-04T06:00:00.000Z',knownAt:null,payloadSha256:sha,attempts:1,rateLimitRemaining:null};
  const names=['9','8'];
  const teams=names.map((id,i)=>({providerTeamId:id,name:null,players:Array.from({length:5},(_,j)=>({
    providerPlayerId:String(1+i*5+j),name:null,
  }))}));
  const receipt=async(data:typeof teams,time:string)=>{
    const body=JSON.stringify({source,data});
    await sql`INSERT INTO upcoming_source_observations(cache_key,provider,source_endpoint,source_payload_sha256,
      source_fetched_at,recorded_at,snapshot_sha256,snapshot_text) VALUES ('tournament:4','pandascore',${source.endpoint},
      ${sha},${source.fetchedAt},${time},${hash(body)},${body})`.execute(db);
  };
  await receipt(teams,firstMapAt);
  expect(await status()).toEqual(['roster_late','roster_late']);
  await receipt(teams.slice(0,1),'2021-04-04T06:05:00Z');
  expect(await status()).toEqual(['accounts_incomplete','team_missing']);
  await receipt(teams,'2021-04-04T06:06:00Z');
  const owner=(await sql<{id:string}>`INSERT INTO app_users(login,password_hash) VALUES ('fixture-owner',${'x'.repeat(40)}) RETURNING id`.execute(db)).rows[0]!.id;
  await sql`INSERT INTO teams(id,name) VALUES (8,'Synthetic A'),(9,'Synthetic B')`.execute(db);
  await sql`INSERT INTO players(id,nickname) SELECT i,'Synthetic '||i FROM generate_series(1,10) i`.execute(db);
  const time='2021-04-04T06:10:00Z';
  const binding=(await sql<{id:string}>`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,
    team_id,revision,recorded_at,request,binding) VALUES (${owner},${randomUUID()},9,9,1,${time},'{}','{}') RETURNING id`.execute(db)).rows[0]!.id;
  const links=async(min:number,max:number,at:string,bindingId:string)=>{
    await sql`INSERT INTO provider_player_links(owner_user_id,provider,external_player_id,player_id,account_id,binding_id,recorded_at)
      SELECT ${owner},'pandascore',i,i,(500+i)::text,${bindingId},${at} FROM generate_series(${min}::int,${max}::int) i`.execute(db);
  };
  await links(1,9,time,binding);
  await links(10,10,firstMapAt,binding);
  const partial=await audit();
  expect(partial.teams[1]).toMatchObject({status:'accounts_incomplete',firstLinkedAfterCutoff:['10']});
  const early=(await sql<{id:string}>`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,
    team_id,revision,recorded_at,request,binding) VALUES (${owner},${randomUUID()},8,8,1,${time},'{}','{}') RETURNING id`.execute(db)).rows[0]!.id;
  await links(10,10,'2021-04-04T06:49:56.999999Z',early);
  expect((await audit()).status).toBe('ready');
  const target={matchId:'21',stage:'4',teams:['9','8'],firstMap:'104',firstMapAt};
  const archive=await readArchiveLineupCoverage(url,{format:'bo5-bound-map-clocks-v1',rows:[
    {...target,matchId:'28',stage:'7',firstMap:'105'},
    {...target,matchId:'29',firstMap:'106',firstMapAt:'2021-04-04T06:00:00Z'},
    target,
    {...target,matchId:'30',firstMap:'107',teams:[]},
    {...target,matchId:'31',firstMap:null,firstMapAt:null},
  ]});
  expect(archive).toMatchObject({pairTiming:'not_assessed',counts:{
    catalogueFinals:5,verifiedStarts:4,checkedFinals:3,bothFivesReady:1,noStageRosterSaved:1,
    stageRosterSavedOnlyAfterCutoff:1,finalsByTeamStatus:{roster_missing:1,roster_late:1,team_missing:1,ready:1},
    teamsByStatus:{roster_missing:2,roster_late:1,team_missing:1,ready:2},
  }});
  expect(archive.rows.map(row=>row.matchId)).toEqual(['28','29','21']);
  const scenario=(await sql<{id:string}>`INSERT INTO scenarios(owner_user_id,team_a_id,team_b_id) VALUES (${owner},8,9) RETURNING id`.execute(db)).rows[0]!.id;
  const prep={providerTeamAId:'8',providerTeamBId:'9',lineupA:[6,7,8,9,10].map(id=>({playerId:String(id)})),
    lineupB:[1,2,3,4,5].map(id=>({playerId:String(id)}))};
  const save=async(at:string)=>sql`INSERT INTO upcoming_forecast_preparations(owner_user_id,request_id,provider_match_id,scenario_id,request,plan,created_at)
    VALUES (${owner},${randomUUID()},21,${scenario},${JSON.stringify(prep)},'{}',${at})`.execute(db);
  await save(firstMapAt);
  expect((await audit()).basis).toBe('tournament_registration');
  await save(time);
  expect(await audit()).toMatchObject({status:'ready',basis:'match_preparation',teams:[{teamId:'9',players:expect.arrayContaining([expect.objectContaining({accountId:'501'})])},{teamId:'8'}]});
  // A global correction to a different local player supersedes a legacy link on the old team.
  const oldMapping={usable:true,players:[{identityStatus:'verified',providerPlayerId:'12',playerId:'1',accountId:'501'}]};
  await sql`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,team_id,revision,recorded_at,request,binding)
    VALUES (${owner},${randomUUID()},9,9,2,${time},'{}',${JSON.stringify(oldMapping)})`.execute(db);
  await sql`INSERT INTO provider_player_links(owner_user_id,provider,external_player_id,player_id,account_id,binding_id,recorded_at)
    VALUES (${owner},'pandascore',12,6,'506',${early},${time})`.execute(db);
  expect((await audit()).teams).toMatchObject([{teamId:'9',status:'ready'},{teamId:'8',status:'identity_conflict'}]);
  await save(time);
  expect(await audit()).toMatchObject({status:'ambiguous_preparation'});
},30000);
