import {afterAll,beforeAll,expect,it} from 'vitest';
import {testDatabase} from '../helpers/postgres.js';
import {sql} from '../../packages/db/dist/index.js';
import {createHash,randomUUID} from 'node:crypto';
import {auditTiming,readDatabaseTiming,readObservations,report} from '../../tools/research/bo5-first-map-timing.mjs';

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
},30000);
