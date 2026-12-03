import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {collect,findFirstPairs} from '../../tools/research/collect-dl30-first-pairs.mjs';

test('selects all current pairs from their earliest fresh pre-start observations', async()=>{
  const db=new pg.Client({connectionString:process.env.DATABASE_URL});
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL search_path TO pg_temp');
    await db.query(`CREATE TEMP TABLE upcoming_source_observations
      (id bigint,cache_key text,recorded_at timestamptz,source_fetched_at timestamptz)`);
    await db.query(`CREATE TEMP TABLE bo3_readiness_observations
      (provider_match_id bigint,schedule_observation_id bigint,scheduled_at timestamptz,observed_at timestamptz,
       provider_tournament_id bigint,provider_edition_id bigint,opponents jsonb)`);
    await db.query(`INSERT INTO upcoming_source_observations
      SELECT n,'schedule',stamp,CASE WHEN n=2 THEN stamp-interval '5 minutes' ELSE stamp END
      FROM generate_series(1,5) n CROSS JOIN LATERAL
        (SELECT '2026-12-03T11:00:00Z'::timestamptz+n*interval '1 minute' AS stamp) t`);
    for (const [page,teams] of [[1,['7']],[2,['7','8']],[3,['7','8']],[4,['8','7']],[5,['7','9']]]) {
      await db.query(`INSERT INTO bo3_readiness_observations
        SELECT 11,id,'2026-12-03T12:00Z',recorded_at,22545,11243,$2::jsonb
        FROM upcoming_source_observations WHERE id=$1`,[page,JSON.stringify(teams.map(providerTeamId=>({providerTeamId})))]);
    }
    // At page 4 the second series has reached its scheduled time.
    await db.query(`INSERT INTO bo3_readiness_observations
      SELECT 12,schedule_observation_id,'2026-12-03T11:04Z',observed_at,22545,11243,opponents
      FROM bo3_readiness_observations WHERE provider_match_id=11`);
    assert.deepEqual((await findFirstPairs(db,'1')).pairs,[]);
    assert.equal((await findFirstPairs(db,'2')).reason,'SCHEDULE_SOURCE_STALE');
    assert.deepEqual((await findFirstPairs(db,'3')).pairs.map(p=>p.meetingId),['11','12']);
    assert.deepEqual((await findFirstPairs(db,'4')).pairs,[{meetingId:'11',pageId:'3',team1:'7',team2:'8'}]);
    assert.deepEqual((await findFirstPairs(db,'5')).pairs,[{meetingId:'11',pageId:'5',team1:'7',team2:'9'}]);
    assert.equal((await collect(db,'1')).status,'no_eligible_pairs');
    const concurrent=new pg.Client({connectionString:process.env.DATABASE_URL});
    await concurrent.connect();
    try { assert.deepEqual(await collect(concurrent,'1'),{status:'already_running'}); }
    finally { await concurrent.end(); }
  } finally { await db.end(); }
});
