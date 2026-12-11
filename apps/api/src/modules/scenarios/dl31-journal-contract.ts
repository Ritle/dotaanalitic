import { z } from 'zod';

const time = z.iso.datetime({ precision: 3 });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const Dl31AssessmentStatusSchema = z.enum(['insufficient', 'negative', 'positive', 'positive_synthetic_only']);
const metricFailure = z.enum(['log_loss_h1', 'log_loss_h0', 'brier', 'calibration']);
const sampleFloor = z.object({ actual: z.int().nonnegative(), minimum: z.int().positive() })
  .refine(({ actual, minimum }) => actual < minimum);
const assessmentSummary = z.object({
  status: Dl31AssessmentStatusSchema,
  coverageBelowMinimum: z.boolean(),
  inventoryOrBudgetBlocked: z.boolean().optional(),
  outcomesBelowMinimum: z.boolean().optional(),
  metricFailures: z.array(metricFailure).optional(),
  sampleShortfall: z.object({ maps: sampleFloor.nullable(), series: sampleFloor.nullable() }).nullable().optional(),
  coverage: z.object({ pairedMaps: z.int().nonnegative(), verifiedProDenominator: z.int().positive() })
    .refine(({ pairedMaps, verifiedProDenominator }) => pairedMaps <= verifiedProDenominator).nullable(),
});

export const Dl31JournalStatusSchema = z.object({
  status: z.enum(['schema_required', 'registration_required', 'assessment_not_due', 'assessment_due',
    'assessment_reserved', 'assessment_started_result_unknown', 'assessment_result_saved']),
  assessmentAt: time,
  checkedAt: time.nullable(),
  registeredAt: time.nullable(),
  result: z.object({
    runId: z.uuid(), savedAt: time, sha256, syntheticOnly: z.boolean(), assessment: assessmentSummary.nullable().optional(),
  }).nullable(),
}).strict();
