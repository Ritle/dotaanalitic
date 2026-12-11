import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registrySha, sql } from '@dota/db';
import { testDatabase } from '../../../tests/helpers/postgres.js';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { AuthService } from '../src/modules/auth/service.js';

let database: Awaited<ReturnType<typeof testDatabase>>;
let app: FastifyInstance;
let owner: string;
let cookie: string;
const path = '/api/v1/draft-lab/h2-assessment';

beforeAll(async () => {
  database = await testDatabase();
  const password = randomBytes(24).toString('base64url');
  await new AuthService(database.db).provision('dl31-test-owner', password);
  app = await buildApp(readConfig({ DATABASE_URL: database.url }), { db: database.db, logger: false });
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:5173' },
    payload: { login: 'dl31-test-owner', password } });
  expect(login.statusCode).toBe(200);
  owner = login.json().owner.id;
  const cookies = login.headers['set-cookie'];
  cookie = (Array.isArray(cookies) ? cookies : [cookies!]).map(value => value.split(';')[0]).join('; ');
}, 60000);

afterAll(async () => {
  await app?.close();
  await database?.close();
}, 30000);

const get = (url = path) => app.inject({ method: 'GET', url, headers: { cookie } });
async function clock(at: string) {
  await sql`CREATE OR REPLACE FUNCTION conditional_real_registration_clock() RETURNS timestamptz LANGUAGE sql VOLATILE
    AS ${sql.lit(`SELECT '${at}'::timestamptz`)}`.execute(database.db);
}

test('reads owner journal states and returns the original report bytes only after verifying the hash', async () => {
  const anonymousReport = path + '/' + randomUUID() + '/report';
  expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url: anonymousReport })).statusCode).toBe(401);
  expect((await get(path + '/invalid/report')).statusCode).toBe(400);
  expect((await get(anonymousReport)).statusCode).toBe(404);
  expect((await get()).json()).toMatchObject({ status: 'registration_required', registeredAt: null, result: null });

  const registeredAt = '2027-01-20T01:00:00.000Z';
  const assessmentAt = '2027-02-09T00:00:00.000Z';
  await clock(registeredAt);
  const inventory = '{"mapIds":[],"openDotaSeriesIds":[],"pandaScoreMeetingIds":[]}';
  const candidateSha = registrySha('synthetic candidate');
  const environmentSha = registrySha('synthetic environment');
  const { rows: migrationPins } = await sql<{ filename: string; checksum: string }>`
    SELECT filename, checksum FROM schema_migrations WHERE filename IN ('082_dl31_assessment_reservation.sql', '083_dl31_assessment_execution.sql')
  `.execute(database.db);
  const evidence = JSON.stringify({ format: 'dl31-owner-review-v2', scheduleCheckedAt: registeredAt,
    firstScheduledAt: '2027-01-21T00:00:00.000Z', exclusionUnionSha256: registrySha(inventory),
    manifest: { candidateSha256: candidateSha, environmentSha256: environmentSha,
      code: Object.fromEntries(migrationPins.map(row => ['packages/db/migrations/' + row.filename, row.checksum])) },
  });
  const digest = registrySha(evidence);
  // Seed the already-approved registration in the disposable DB. Reservation and result use normal guards.
  await database.db.transaction().execute(async tx => {
    await sql`ALTER TABLE dl31_registration_plans DISABLE TRIGGER dl31_plan_write`.execute(tx);
    await sql`ALTER TABLE dl31_registration_receipts DISABLE TRIGGER dl31_receipt_write`.execute(tx);
    await sql`INSERT INTO dl31_registration_plans VALUES (${digest},${owner}::uuid,${evidence},${inventory},
      ${registeredAt}::timestamptz,pg_current_xact_id())`.execute(tx);
    await sql`INSERT INTO dl31_registration_receipts (digest,observed_at) VALUES (${digest},${registeredAt}::timestamptz)`.execute(tx);
    await sql`ALTER TABLE dl31_registration_plans ENABLE TRIGGER dl31_plan_write`.execute(tx);
    await sql`ALTER TABLE dl31_registration_receipts ENABLE TRIGGER dl31_receipt_write`.execute(tx);
  });
  expect((await get()).json()).toMatchObject({ status: 'assessment_not_due', registeredAt, assessmentAt, result: null });
  await clock(assessmentAt);
  expect((await get()).json()).toMatchObject({ status: 'assessment_due', result: null });
  const { rows: [reservation] } = await sql<{ run_id: string }>`
    INSERT INTO dl31_assessment_reservations (registration_sha256,report_sha256,bundle_sha256,candidate_sha256,environment_sha256,checked_at)
    VALUES (${digest},${registrySha('source report')},${registrySha('bundle')},${candidateSha},${environmentSha},${assessmentAt}::timestamptz)
    RETURNING run_id
  `.execute(database.db);
  const runId = reservation!.run_id;
  const url = path + '/' + runId + '/report';
  expect((await get()).json()).toMatchObject({ status: 'assessment_reserved', result: null });
  expect((await get(url)).statusCode).toBe(404);
  await sql`INSERT INTO dl31_assessment_starts (run_id,synthetic_only) VALUES (${runId}::uuid,true)`.execute(database.db);
  expect((await get()).json()).toMatchObject({ status: 'assessment_started_result_unknown', result: null });
  const text = JSON.stringify({ format: 'conditional-future-evaluation-report-v1', syntheticOnly: true,
    deployable: false, activationAllowed: false, status: 'insufficient', note: 'Тест',
    counts: { pairedMaps: 2, pairedSeries: 1, verifiedProDenominator: 3 }, coverage: 2 / 3,
    dataReasons: ['COVERAGE_BELOW_0_80', 'MAPS_BELOW_50', 'SERIES_BELOW_25', 'LABELS_BELOW_10_EACH'],
    metricReasons: ['NO_SIGNIFICANT_LOGLOSS_GAIN_OVER_H1'],
  }, null, 2) + '\n';
  await sql`INSERT INTO dl31_assessment_results (run_id,report_text) VALUES (${runId}::uuid,${text})`.execute(database.db);
  const status = (await get()).json();
  expect(status).toMatchObject({ status: 'assessment_result_saved', result: { runId, sha256: registrySha(text), syntheticOnly: true } });
  expect(status.result.assessment).toEqual({ status: 'insufficient', coverageBelowMinimum: true, inventoryOrBudgetBlocked: false,
    coverage: { pairedMaps: 2, verifiedProDenominator: 3 },
    outcomesBelowMinimum: true,
    metricFailures: [],
    sampleShortfall: { maps: { actual: 2, minimum: 50 }, series: { actual: 1, minimum: 25 } },
  });
  expect(status.result).not.toHaveProperty('reportText');
  const result = await get(url);
  expect(result.statusCode).toBe(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.headers['content-disposition']).toContain('attachment;');
  expect(result.rawPayload.equals(Buffer.from(text))).toBe(true);

  await sql`UPDATE app_users SET account_role='user' WHERE id=${owner}::uuid`.execute(database.db);
  try {
    expect((await get()).statusCode).toBe(403);
    expect((await get(url)).statusCode).toBe(403);
  } finally {
    await sql`UPDATE app_users SET account_role='owner' WHERE id=${owner}::uuid`.execute(database.db);
  }
  await database.db.transaction().execute(async tx => {
    await sql`ALTER TABLE dl31_assessment_results DISABLE TRIGGER dl31_assessment_result_write`.execute(tx);
    await sql`UPDATE dl31_assessment_results SET report_text=report_text||' ' WHERE run_id=${runId}::uuid`.execute(tx);
    await sql`ALTER TABLE dl31_assessment_results ENABLE TRIGGER dl31_assessment_result_write`.execute(tx);
  });
  const rejected = await get(url);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json()).toMatchObject({ error: { code: 'DL31_REPORT_INTEGRITY' } });
  expect(rejected.payload).not.toContain('Тест');
  expect((await get()).json()).toMatchObject({ status: 'assessment_result_saved', result: { assessment: null } });

  await sql`ALTER TABLE dl31_assessment_results RENAME TO dl31_assessment_fixture_results`.execute(database.db);
  expect((await get()).json()).toMatchObject({ status: 'schema_required', result: null });
  expect((await get(url)).statusCode).toBe(404);
}, 30000);
