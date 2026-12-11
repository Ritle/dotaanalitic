import { registrySha, sql, type Db } from '@dota/db';
import { z } from 'zod';
import { Dl31AssessmentStatusSchema, Dl31JournalStatusSchema } from './dl31-journal-contract.js';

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
const reportSummarySchema = z.object({
  status: Dl31AssessmentStatusSchema,
  dataReasons: z.array(z.string()).optional(),
  metricReasons: z.array(z.string()).optional(),
  reasons: z.array(z.string()).optional(),
  counts: z.unknown().optional(),
  coverage: z.number().min(0).max(1).nullish(),
});
const measuredCountsSchema = z.object({ pairedMaps: z.int().nonnegative(), verifiedProDenominator: z.int().positive() });
const seriesCountSchema = z.object({ pairedSeries: z.int().nonnegative() });
const metricReasonGroups = [
  ['log_loss_h1', ['NO_SIGNIFICANT_LOGLOSS_GAIN_OVER_H1']],
  ['log_loss_h0', ['LOGLOSS_NOT_BETTER_THAN_H0']],
  ['brier', ['BRIER_WORSE_THAN_H0', 'BRIER_WORSE_THAN_H1']],
  ['calibration', ['H2_ECE_ABOVE_0_10']],
] as const;

// These numbers are part of the frozen report's reason codes. Do not infer unmet criteria from counts alone.
function sampleFloor(reasons: string[], code: string, actual: number, minimum: number) {
  return reasons.includes(code) && actual < minimum ? { actual, minimum } : null;
}

function sampleShortfall(pairedMaps: number, counts: unknown, reasons: string[]) {
  const seriesCount = seriesCountSchema.safeParse(counts);
  const maps = sampleFloor(reasons, 'MAPS_BELOW_50', pairedMaps, 50);
  const series = seriesCount.success && seriesCount.data.pairedSeries <= pairedMaps
    ? sampleFloor(reasons, 'SERIES_BELOW_25', seriesCount.data.pairedSeries, 25) : null;
  return maps || series ? { maps, series } : null;
}

export class Dl31JournalIntegrityError extends Error {}

function verifiedReport(text: string, digest: string, syntheticOnly: boolean): unknown {
  if (registrySha(text) !== digest) throw new Dl31JournalIntegrityError();
  let contents: unknown;
  try { contents = JSON.parse(text); } catch { throw new Dl31JournalIntegrityError(); }
  const report = reportSchema.safeParse(contents);
  if (!report.success || report.data.syntheticOnly !== syntheticOnly) throw new Dl31JournalIntegrityError();
  return contents;
}

function summarizeReport(text: string, digest: string, syntheticOnly: boolean) {
  try {
    const parsed = reportSummarySchema.safeParse(verifiedReport(text, digest, syntheticOnly));
    if (!parsed.success) return null;
    const { status, dataReasons, metricReasons, reasons, counts, coverage } = parsed.data;
    if ((status === 'positive' && syntheticOnly) || (status === 'positive_synthetic_only' && !syntheticOnly)) return null;
    // Older reports may contain only an outcome. A denominator alone is not measured coverage.
    const measuredCounts = measuredCountsSchema.safeParse(counts);
    const measured = measuredCounts.success &&
      coverage === measuredCounts.data.pairedMaps / measuredCounts.data.verifiedProDenominator ? measuredCounts.data : null;
    const inventoryOrBudgetBlocked = status === 'insufficient' && coverage == null &&
      (reasons?.includes('INVENTORY_INCOMPLETE_OR_BUDGET_EXCEEDED') ?? false);
    return { status, coverage: measured, inventoryOrBudgetBlocked,
      metricFailures: status === 'negative' ? metricReasonGroups
        .filter(([, codes]) => codes.some(code => metricReasons?.includes(code)))
        .map(([group]) => group) : [],
      outcomesBelowMinimum: status === 'insufficient' && !inventoryOrBudgetBlocked &&
        (dataReasons?.includes('LABELS_BELOW_10_EACH') ?? false),
      sampleShortfall: status === 'insufficient' && measured
        ? sampleShortfall(measured.pairedMaps, counts, dataReasons ?? []) : null,
      coverageBelowMinimum: !inventoryOrBudgetBlocked && status === 'insufficient' &&
        (dataReasons?.includes('COVERAGE_BELOW_0_80') ?? false) };
  } catch (error) {
    if (error instanceof Dl31JournalIntegrityError) return null;
    throw error;
  }
}

function isMissingSchema(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '42P01';
}

export async function readDl31JournalStatus(db: Db, ownerId: string) {
  const empty = { assessmentAt, checkedAt: null, registeredAt: null, result: null };
  try {
    const { rows: [row] } = await sql<{
      checked_at: Date; digest: string | null; evidence: string | null; inventory_sha: string | null;
      observed_at: Date | null; run_id: string | null; started_at: Date | null; synthetic_only: boolean | null;
      saved_at: Date | null; result_sha256: string | null; report_text: string | null;
    }>`
      SELECT conditional_real_registration_clock() AS checked_at, journal.*
      FROM (SELECT true AS singleton) lookup
      LEFT JOIN LATERAL (
        SELECT p.digest, p.evidence, encode(sha256(convert_to(p.inventory_text,'UTF8')),'hex') AS inventory_sha,
               r.observed_at, q.run_id, s.started_at, s.synthetic_only, a.saved_at, a.result_sha256, a.report_text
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
      assessment: summarizeReport(row.report_text!, row.result_sha256!, row.synthetic_only!),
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
    verifiedReport(row.report_text, row.result_sha256, row.synthetic_only);
    return row.report_text;
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}
