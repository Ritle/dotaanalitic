import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ScheduleCacheRepository, SchedulePageRepository, sql } from '../dist/index.js';
import { testDatabase } from '../../../tests/helpers/postgres.js';
import { syntheticTargetMatch } from '../../../tests/helpers/schedule-target.js';

let database: Awaited<ReturnType<typeof testDatabase>>;
beforeEach(async () => { database = await testDatabase(); }, 30_000);
afterEach(async () => { await database?.close(); }, 30_000);

const source = (endpoint: string) => ({
  provider: 'pandascore', endpoint, fetchedAt: new Date(Date.now() - 10_000).toISOString(),
  knownAt: null, payloadSha256: 'a'.repeat(64), adapterVersion: 'synthetic-readiness',
  attempts: 1, rateLimitRemaining: null
});
const firstPage = '/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20';
const secondPage = '/dota2/matches/upcoming?sort=scheduled_at,id&page=2&per_page=20';
const fixture = syntheticTargetMatch({ eventSeries: { providerEventSeriesId: '79', name: 'Synthetic edition' } });

test('records partial BO3 from page one and a full observation on page two without changing earlier evidence', async () => {
  const { db } = database;
  const cache = new ScheduleCacheRepository(db);
  const pages = new SchedulePageRepository(db);
  const rows = async () => (await sql<{
    id: string; schedule_observation_id: string | null; page_observation_id: string | null; opponents: unknown;
  }>`SELECT id,schedule_observation_id,page_observation_id,opponents FROM bo3_readiness_observations ORDER BY id`.execute(db)).rows;
  const lease = (await cache.claim('schedule'))!;
  await cache.publish('schedule', lease, { source: source(firstPage), data: [
    { ...fixture, opponents: fixture.opponents.slice(0, 1) },
    { ...fixture, providerMatchId: '10', seriesBestOf: 5 },
    { ...fixture, providerMatchId: '11', status: 'running' }
  ] }, true);
  const early = await rows();
  expect(early).toHaveLength(1);
  expect(early[0]).toMatchObject({ page_observation_id: null, opponents: [
    { providerTeamId: '74', rosterAvailable: false, lineupReady: false, playersWithHistory: null }
  ] });

  const players = Array.from({ length: 5 }, (_, i) => ({
    providerPlayerId: String(100 + i), playerId: String(200 + i),
    accountId: String(300 + i), identityStatus: 'verified'
  }));
  const rosterLease = (await cache.claim('tournament:71'))!;
  await cache.publish('tournament:71', rosterLease, {
    source: source('/tournaments/71/rosters'),
    data: fixture.opponents.map(team => ({
      ...team, players: players.map(p => ({ providerPlayerId: p.providerPlayerId, name: null }))
    }))
  }, true);
  const owner = (await sql<{id:string}>`INSERT INTO app_users(login,password_hash)
    VALUES('synthetic-readiness',repeat('x',40)) RETURNING id`.execute(db)).rows[0]!.id;
  await sql`INSERT INTO teams(id,name) VALUES(1,'Synthetic A'),(2,'Synthetic B')`.execute(db);
  await sql`INSERT INTO players(id,nickname,opendota_account_id)
    SELECT n,'Synthetic',n+100 FROM generate_series(200,204) n`.execute(db);
  await sql`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,team_id,revision,
    recorded_at,request,binding) VALUES (${owner}::uuid,${randomUUID()}::uuid,74,1,1,now()-interval '1 second','{}',
    ${JSON.stringify({ usable: true, players })}::jsonb),
    (${owner}::uuid,${randomUUID()}::uuid,75,2,1,now()-interval '1 second','{}',
    ${JSON.stringify({ usable: true, players: players.map((p,i) => i===0 ? {...p, providerPlayerId:'999'} : p) })}::jsonb)`.execute(db);
  await sql`INSERT INTO heroes(id,internal_name,localized_name)
    SELECT n,'synthetic'||n,'Synthetic' FROM generate_series(1,5) n`.execute(db);
  await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,detail_status,synced_at)
    VALUES(42,now()-interval '2 hours',60,true,true,'complete',now()-interval '1 hour'),
          (43,now()-interval '2 hours',60,true,false,'complete',now()-interval '1 hour'),
          (44,now()-interval '2 hours',60,true,true,'complete',now()+interval '1 hour')`.execute(db);
  await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id)
    SELECT 42,n,'radiant',200+n,1+n FROM generate_series(0,3) n
    UNION ALL SELECT 43,4,'radiant',204,5 UNION ALL SELECT 44,4,'radiant',204,5`.execute(db);

  const pageLease = (await pages.claim(2))!;
  const pagePayload = { source: source(secondPage), data: [fixture] };
  await pages.publish(2, pageLease, pagePayload);
  await pages.publish(2, pageLease, pagePayload);
  const saved = await rows();
  expect(saved).toHaveLength(2);
  expect(saved[0]).toEqual(early[0]);
  expect(saved[1]).toMatchObject({ schedule_observation_id: null, opponents: [
    { providerTeamId: '74', rosterAvailable: true, lineupReady: true, playersWithHistory: 4 },
    { providerTeamId: '75', rosterAvailable: true, lineupReady: false, playersWithHistory: null }
  ] });
  expect(saved[1]?.page_observation_id).not.toBeNull();
  await expect(sql`DELETE FROM bo3_readiness_observations`.execute(db)).rejects.toThrow();

  const folder = await mkdtemp(join(tmpdir(), 'dota-bo3-readiness-'));
  const output = join(folder, 'readiness.json');
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('../../../tools/research/export-bo3-readiness.mjs', import.meta.url)),
      '79', output], { env: { ...process.env, DATABASE_URL: database.url }, stdio: 'pipe' });
    const report = JSON.parse(await readFile(output, 'utf8'));
    expect(report).toMatchObject({ editionId: '79', rows: [
      { providerMatchId: fixture.providerMatchId, page: 1, opponents: early[0]!.opponents },
      { providerMatchId: fixture.providerMatchId, page: 2, opponents: saved[1]!.opponents }
    ] });
    expect(JSON.stringify(report)).not.toContain('accountId');
  } finally {
    try { await unlink(output); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await rmdir(folder);
  }
}, 30_000);

test('ignores historical schedule rows when called later from another transaction', async () => {
  const { db } = database;
  const snapshot = { source: source(firstPage), data: [fixture] };
  const { rows } = await sql<{id:string}>`INSERT INTO upcoming_source_observations
    (cache_key,provider,source_endpoint,source_payload_sha256,source_fetched_at,snapshot_sha256,snapshot_text)
    VALUES ('schedule','pandascore',${firstPage},repeat('a',64),now()-interval '1 second',repeat('b',64),
    ${JSON.stringify(snapshot)}) RETURNING id`.execute(db);
  await sql`SELECT record_bo3_readiness(${rows[0]!.id}::bigint,NULL)`.execute(db);
  expect((await sql`SELECT id FROM bo3_readiness_observations`.execute(db)).rows).toHaveLength(0);
});
