import {createHash} from 'node:crypto';
import {sql,type Db} from '../../../../../packages/db/src/index';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export async function reserveSyntheticDl31(db: Db, ownerId: string) {
  if (!/^codex_ingest_[a-f0-9]{12}$/.test((await sql<{name:string}>`SELECT current_database() AS name`.execute(db)).rows[0]?.name ?? '')) {
    throw new Error('DL31 journal fixture requires a disposable database');
  }
  const registeredAt = '2027-01-20T01:00:00.000Z';
  const assessmentAt = '2027-02-09T00:00:00.000Z';
  const inventory = '{"mapIds":[],"openDotaSeriesIds":[],"pandaScoreMeetingIds":[]}';
  const {rows: migrations} = await sql<{filename: string; checksum: string}>`
    SELECT filename,checksum FROM schema_migrations
    WHERE filename IN ('082_dl31_assessment_reservation.sql','083_dl31_assessment_execution.sql')
  `.execute(db);
  const candidateSha256 = sha256('synthetic candidate');
  const environmentSha256 = sha256('synthetic environment');
  const evidence = JSON.stringify({
    format:'dl31-owner-review-v2',scheduleCheckedAt:registeredAt,firstScheduledAt:'2027-01-21T00:00:00.000Z',
    exclusionUnionSha256:sha256(inventory),
    manifest:{candidateSha256,environmentSha256,
      code:Object.fromEntries(migrations.map(({filename,checksum}) => ['packages/db/migrations/'+filename,checksum]))}
  });
  const registrationSha256 = sha256(evidence);
  // Only the approved registration is seeded in this disposable database. Later writes use the normal guards.
  await db.transaction().execute(async tx => {
    await sql`CREATE OR REPLACE FUNCTION conditional_real_registration_clock() RETURNS timestamptz LANGUAGE sql VOLATILE
      AS ${sql.lit(`SELECT '${assessmentAt}'::timestamptz`)}`.execute(tx);
    await sql`ALTER TABLE dl31_registration_plans DISABLE TRIGGER dl31_plan_write`.execute(tx);
    await sql`ALTER TABLE dl31_registration_receipts DISABLE TRIGGER dl31_receipt_write`.execute(tx);
    await sql`INSERT INTO dl31_registration_plans VALUES (${registrationSha256},${ownerId}::uuid,
      ${evidence},${inventory},${registeredAt}::timestamptz,pg_current_xact_id())`.execute(tx);
    await sql`INSERT INTO dl31_registration_receipts (digest,observed_at)
      VALUES (${registrationSha256},${registeredAt}::timestamptz)`.execute(tx);
    await sql`ALTER TABLE dl31_registration_plans ENABLE TRIGGER dl31_plan_write`.execute(tx);
    await sql`ALTER TABLE dl31_registration_receipts ENABLE TRIGGER dl31_receipt_write`.execute(tx);
  });
  const {rows: [reservation]} = await sql<{run_id: string}>`
    INSERT INTO dl31_assessment_reservations
      (registration_sha256,report_sha256,bundle_sha256,candidate_sha256,environment_sha256,checked_at)
    VALUES (${registrationSha256},${sha256('source report')},${sha256('bundle')},${candidateSha256},
      ${environmentSha256},${assessmentAt}::timestamptz) RETURNING run_id
  `.execute(db);
  return reservation!.run_id;
}

export async function storeSyntheticDl31(db: Db, runId: string, report: string) {
  await sql`INSERT INTO dl31_assessment_starts (run_id,synthetic_only) VALUES (${runId}::uuid,true)`.execute(db);
  await sql`INSERT INTO dl31_assessment_results (run_id,report_text) VALUES (${runId}::uuid,${report})`.execute(db);
}
