import {afterAll,beforeAll,expect,it} from 'vitest';
import {testDatabase} from '../helpers/postgres.js';
import {sql} from '../../packages/db/dist/index.js';
import {readObservations,report} from '../../tools/research/bo5-first-map-timing.mjs';

let database:Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{database=await testDatabase();},120000);
afterAll(async()=>{await database?.close();});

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
