import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sql } from '@dota/db';
import { loadClockScopes, type ClockEvidence } from '../../../tools/research/bo5-final-clock.mjs';
import { testDatabase } from '../../../tests/helpers/postgres.js';
import { BO5_CLOCK_QUEUE, registerBo5ClockWorker } from '../src/bo5-final-clocks.js';
import { createQueue } from '../src/queue.js';

let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => { database = await testDatabase(); }, 120000);
afterAll(async () => { await database?.close(); }, 60000);

const archives = [
  {
    name: '1win Essence III', edition: '11185', match: '1793347', first: '9095571488', at: '2026-11-18T16:00:56.000Z',
    file: 's309-generic-1win-evidence-v1.json', sha: 'aa2deaa469cc827242dca462bd3ac4765fc5bdee85b27601e9ea8e7be7f4695c',
  },
  {
    name: 'BLAST Slam IX', edition: '11187', match: '1816502', first: '9110755125', at: '2026-11-29T15:19:34.000Z',
    file: 's309-blast-ix-map-clock-input-r1.json', sha: '5ce3ccc0b4d57f1eecd2f0f86bd6e457d03d89f3c8586eedb46b97e1f3f966a1',
  },
];
const archiveDir = process.env.BO5_CLOCK_REPLAY_DIR;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function simulatedEvidence(target: typeof archives[number]) {
  const beginAt = new Date(target.at);
  const after = (seconds: number) => new Date(beginAt.getTime() + seconds * 1000).toISOString();
  const firstMapStart = beginAt.getTime() / 1000;
  // Include the late source receipts so the test distinguishes event time and observation time.
  return {
    sources: {
      panda: { url: 'https://api.pandascore.co/matches/' + target.match, fetchedAt: after(4200), rawSha: 'a'.repeat(64) },
      valve: { url: 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=20486&delay_seconds=0',
        fetchedAt: after(4300), rawSha: 'b'.repeat(64) },
      openDota: {
        query: 'SELECT match_id::text, series_id::text, leagueid::text, series_type, start_time, duration, radiant_team_id::text, dire_team_id::text FROM matches WHERE leagueid = 20486 AND series_id = 1169958 ORDER BY start_time,match_id LIMIT 6',
        fetchedAt: after(4400), rawSha: 'c'.repeat(64),
      },
    },
    panda: {
      match: target.match, edition: target.edition, stage: '22402', title: 'Grand Final: A vs B', format: 5,
      status: 'running', forfeit: false, teams: ['10', '20'],
      games: [{ position: 1, status: 'finished', forfeit: false, begin: after(10), end: after(3570), direct: [] }],
    },
    grid: {
      league: '20486', node: { id: 44, series: '1169958', started: true, teams: ['30', '40'], maps: [target.first],
        feeders: [{ route: 'upper', node: 43 }, { route: 'lower', node: 50 }] },
      finals: [{ id: '1169958', teams: ['30', '40'], start: firstMapStart, maps: [target.first] }],
    },
    maps: [{
      match_id: target.first, series_id: '1169958', leagueid: '20486', series_type: 2, start_time: firstMapStart,
      duration: 3600, radiant_team_id: '30', dire_team_id: '40',
    }],
  };
}

const cases = archiveDir ? archives : [{
  ...archives[0]!, name: 'synthetic final', first: '12345678',
  at: new Date(Math.floor(Date.now() / 1000 - 7200) * 1000).toISOString(),
}];
it.each(cases)('queues the check, waits, records and exports one clock for $name', async (target) => {
  const configured = (await loadClockScopes()).find(s => s.fixture.matchId === target.match)!;
  // Shift only the poll window. The replay retains original series IDs, game ordinals and source times.
  const scope = { ...configured, fixture: { ...configured.fixture, scheduledAt: new Date(Date.now() - 1000).toISOString() } };
  const bytes = archiveDir ? await readFile(join(archiveDir, target.file)) : null;
  if (bytes) expect(digest(bytes)).toBe(target.sha);
  const evidence = bytes ? JSON.parse(bytes.toString()) as ReturnType<typeof simulatedEvidence> : simulatedEvidence(target);
  const boss = await createQueue(database.url);
  const dir = await mkdtemp(join(tmpdir(), 'bo5-clock-replay-'));
  let phase = 'waiting';
  let requests = 0;
  try {
    const capture = async (): Promise<ClockEvidence> => {
      requests++;
      if (phase === 'quota') throw Object.assign(new Error('limited'), { retryAfterMs: 600000 });
      const { panda, grid, maps, sources } = evidence;
      if (phase === 'waiting') return {
        panda: { ...panda, status: 'running', games: [{ ...panda.games[0], status: 'running' }] },
        sources: { panda: sources.panda }, grid: null, maps: [],
      };
      return { panda, grid, maps, sources };
    };
    await registerBo5ClockWorker(boss, database.db, {}, capture, [scope]);
    expect(await boss.getSchedules(BO5_CLOCK_QUEUE)).toHaveLength(0);
    await registerBo5ClockWorker(boss, database.db, { PANDASCORE_API_TOKEN: 'synthetic' }, capture, [scope]);
    expect(await boss.getSchedules(BO5_CLOCK_QUEUE)).toMatchObject([{ cron: '* * * * *' }]);
    await boss.unschedule(BO5_CLOCK_QUEUE);
    expect(await boss.getSchedules(BO5_CLOCK_QUEUE)).toHaveLength(0);
    const deliver = async () => {
      const jobId = await boss.send(BO5_CLOCK_QUEUE, {});
      expect(jobId).toBeTruthy();
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const job = await boss.getJobById(BO5_CLOCK_QUEUE, jobId!);
        if (job?.state === 'completed') return job.output;
        if (job?.state === 'failed') throw new Error('BO5 queue job failed');
        await delay(120);
      }
      throw new Error('BO5 queue job timed out');
    };
    const due = () => sql`UPDATE bo5_final_clock_checks SET next_check_at='-infinity' WHERE match_id=${target.match}`.execute(database.db);
    expect(await deliver()).toEqual({ status: 'first_game_unconfirmed' });
    expect((await sql`SELECT 1 FROM bo5_final_clocks WHERE match_id=${target.match}`.execute(database.db)).rows).toHaveLength(0);
    expect(await deliver()).toEqual({ status: 'idle' });
    if (!archiveDir) {
      phase = 'quota';
      await due();
      expect(await deliver()).toEqual({ status: 'source_error' });
      const { rows } = await sql`SELECT next_check_at>clock_timestamp()+interval '9 minutes' AS respected
        FROM bo5_final_clock_checks WHERE match_id=${target.match}`.execute(database.db);
      expect(rows).toEqual([{ respected: true }]);
    }
    await due();
    phase = 'ready';
    expect(await deliver()).toEqual({ status: 'recorded' });
    await due();
    expect(await deliver()).toEqual({ status: 'idle' });
    expect(requests).toBe(archiveDir ? 2 : 3);
    const { rows } = await sql`SELECT first_map_id::text,first_map_at,
      recorded_at>first_map_at AS recorded_later FROM bo5_final_clocks WHERE match_id=${target.match}`.execute(database.db);
    expect(rows).toEqual([{ first_map_id: target.first, first_map_at: new Date(target.at), recorded_later: true }]);
    const timing = () => sql`SELECT status,eligible,margin_us::text FROM bo5_finalist_timing
      WHERE match_id=${target.match}`.execute(database.db).then(result => result.rows);
    expect(await timing()).toEqual([{ status: 'no_observation', eligible: false, margin_us: null }]);
    const start = Date.parse(target.at);
    const recordedAt = new Date(start - 1000).toISOString();
    const [firstTeam, secondTeam] = evidence.panda.teams;
    const scheduleSha = 'a'.repeat(64);
    // Synthetic observation using the teams in the archived clock receipt.
    await sql`INSERT INTO bo5_final_watches(match_id,tournament_id,eligible,announced_ids,schedule_sha,schedule_fetched_at)
      VALUES (${target.match},${configured.fixture.stageId},true,'[]',${scheduleSha},${recordedAt})`.execute(database.db);
    await sql`INSERT INTO bo5_finalist_observations(match_id,tournament_id,upper_match_id,lower_match_id,upper_team_id,lower_team_id,
      scheduled_at,schedule_sha,bracket_endpoint,bracket_sha,bracket_evidence,bracket_fetched_at,recorded_at)
      VALUES (${target.match},${configured.fixture.stageId},2,3,${secondTeam},${firstTeam},${new Date(start + 60000).toISOString()},
        ${scheduleSha},'/synthetic',${scheduleSha},'{}',${recordedAt},${recordedAt})`.execute(database.db);
    expect(await timing()).toEqual([{ status: 'before_first_map', eligible: true, margin_us: '1000000' }]);
    await expect(sql`UPDATE bo5_final_clocks SET first_map_at=clock_timestamp() WHERE match_id=${target.match}`.execute(database.db))
      .rejects.toThrow(/Immutable/);

    const run = (output: string, parent: string, parentSha: string) => execFileSync(process.execPath,
      [fileURLToPath(new URL('../../../tools/research/bo5-final-clock.mjs', import.meta.url)), 'catalogue-db', output, parent, parentSha],
      { env: { ...process.env, DATABASE_URL: database.url }, encoding: 'utf8' }).trim();
    const parent = join(dir, 'parent.json'), first = join(dir, 'first.json'), replay = join(dir, 'replay.json');
    const initial = archiveDir
      ? await readFile(join(archiveDir, 's309-bo5-bound-map-clocks-r1.json'))
      : JSON.stringify({ format: 'bo5-bound-map-clocks-v1', inputs: {}, rows: [] });
    if (archiveDir) expect(digest(initial)).toBe('18ef6d95775c985ca873807567662b12aa4eb334483dc148ba756375c948068c');
    await writeFile(parent, initial);
    const resultSha = run(first, parent, digest(initial));
    const result = JSON.parse(await readFile(first, 'utf8'));
    expect(result.rows).toContainEqual(expect.objectContaining({ matchId: target.match, firstMap: target.first, firstMapAt: target.at }));
    if (archiveDir && target.match === '1793347') expect(resultSha).toBe(digest(initial));
    if (archiveDir && target.match === '1816502') {
      const r2 = await readFile(join(archiveDir, 's309-bo5-bound-map-clocks-r2.json'));
      expect(digest(r2)).toBe('f2aba0321a2a88b538cb5d180c53c74ee66f6814c9d10215525a383c299deca0');
      expect(result.rows).toEqual(JSON.parse(r2.toString()).rows);
    }
    expect(run(replay, first, resultSha)).toBe(resultSha);
    expect(await readFile(replay)).toEqual(await readFile(first));
  } finally {
    await boss.stop({ graceful: false });
    await rm(dir, { recursive: true, force: true });
  }
}, 90000);
