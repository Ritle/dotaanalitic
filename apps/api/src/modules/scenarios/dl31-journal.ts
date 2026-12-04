import { registrySha, sql, type Db } from '@dota/db';
import { z } from 'zod';
import { Dl31JournalStatusSchema } from './dl31-journal-contract.js';

// Fixed by the DL31 protocol and enforced by the reservation migration.
const assessmentAt = '2027-02-09T00:00:00.000Z';
const reviewSchema = z.object({
  format: z.literal('dl31-owner-review-v2'),
  scheduleCheckedAt: z.iso.datetime({ precision: 3 }),
  firstScheduledAt: z.iso.datetime({ precision: 3 }),
  exclusionUnionSha256: z.string(),
});
const reportSchema = z.object({
  format: z.literal('conditional-future-evaluation-report-v1'),
  syntheticOnly: z.boolean(),
  deployable: z.literal(false),
  activationAllowed: z.literal(false),
});

export class Dl31JournalIntegrityError extends Error {}

function isMissingSchema(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '42P01';
}

export async function readDl31JournalStatus(db: Db, ownerId: string) {
  const empty = { assessmentAt, checkedAt: null, registeredAt: null, result: null };
  try {
    const { rows: [row] } = await sql<{
      checked_at: Date; digest: string | null; evidence: string | null; inventory_sha: string | null;
      observed_at: Date | null; run_id: string | null; started_at: Date | null; synthetic_only: boolean | null;
      saved_at: Date | null; result_sha256: string | null;
    }>`
      SELECT conditional_real_registration_clock() AS checked_at, journal.*
      FROM (SELECT true AS singleton) lookup
      LEFT JOIN LATERAL (
        SELECT p.digest, p.evidence, encode(sha256(convert_to(p.inventory_text,'UTF8')),'hex') AS inventory_sha,
               r.observed_at, q.run_id, s.started_at, s.synthetic_only, a.saved_at, a.result_sha256
        FROM dl31_registration_receipts r JOIN dl31_registration_plans p USING (digest)
        JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
        LEFT JOIN dl31_assessment_reservations q ON q.registration_sha256=r.digest
        LEFT JOIN dl31_assessment_starts s USING (run_id)
        LEFT JOIN dl31_assessment_results a USING (run_id)
        WHERE r.singleton AND p.owner_id=${ownerId}::uuid
      ) journal ON lookup.singleton
    `.execute(db);
    if (!row) throw new Dl31JournalIntegrityError();
    const checkedAt = row.checked_at.toISOString();
    if (!row.digest) return Dl31JournalStatusSchema.parse({ ...empty, checkedAt, status: 'registration_required' });

    const registeredAt = row.observed_at!.toISOString();
    const review = reviewSchema.safeParse(JSON.parse(row.evidence!));
    if (!review.success || registrySha(row.evidence!) !== row.digest || review.data.exclusionUnionSha256 !== row.inventory_sha ||
        review.data.scheduleCheckedAt > registeredAt || registeredAt >= review.data.firstScheduledAt || registeredAt > checkedAt) {
      throw new Dl31JournalIntegrityError();
    }

    const status = row.saved_at ? 'assessment_result_saved' : row.started_at ? 'assessment_started_result_unknown'
      : row.run_id ? 'assessment_reserved' : checkedAt < assessmentAt ? 'assessment_not_due' : 'assessment_due';
    const result = row.saved_at ? {
      runId: row.run_id, savedAt: row.saved_at.toISOString(), sha256: row.result_sha256, syntheticOnly: row.synthetic_only,
    } : null;
    return Dl31JournalStatusSchema.parse({ status, assessmentAt, checkedAt, registeredAt, result });
  } catch (error) {
    if (isMissingSchema(error)) return Dl31JournalStatusSchema.parse({ ...empty, status: 'schema_required' });
    throw error;
  }
}

export async function readDl31JournalReport(db: Db, ownerId: string, runId: string) {
  try {
    const { rows: [row] } = await sql<{ report_text: string; result_sha256: string; synthetic_only: boolean }>`
      SELECT a.report_text, a.result_sha256, s.synthetic_only
      FROM dl31_assessment_results a
      JOIN dl31_assessment_starts s USING (run_id)
      JOIN dl31_assessment_reservations q USING (run_id)
      JOIN dl31_registration_receipts r ON r.digest=q.registration_sha256 AND r.singleton
      JOIN dl31_registration_plans p ON p.digest=r.digest
      JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
      WHERE a.run_id=${runId}::uuid AND p.owner_id=${ownerId}::uuid
    `.execute(db);
    if (!row) return null;
    if (registrySha(row.report_text) !== row.result_sha256) throw new Dl31JournalIntegrityError();
    const report = reportSchema.safeParse(JSON.parse(row.report_text));
    if (!report.success || report.data.syntheticOnly !== row.synthetic_only) throw new Dl31JournalIntegrityError();
    return row.report_text;
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}
