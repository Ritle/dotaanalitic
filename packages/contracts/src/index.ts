import { z } from 'zod';
export * from './temporal.js';
export * from './identity.js';
export * from './game-context.js';
export * from './dataset.js';
export * from './readiness.js';
export * from './catalog.js';
export * from './pro-maps.js';
// API-facing BIGINT identifiers travel as strings; do not coerce via Number.
export const IdSchema = z.string().regex(/^[1-9]\d*$/);
export const SideSchema = z.enum(['radiant', 'dire']);
export const StageSchema = z.enum(['pre_match', 'post_draft']);
export const ScenarioSlotSchema = z.enum(['A', 'B']);
export const PredictionStatusSchema = z.enum(['pending', 'running', 'done', 'failed', 'unavailable']);
export const StatResultSchema = z.object({
  games: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  winRate: z.number().min(0).max(1).nullable(),
  updatedAt: z.string().datetime().nullable(),
  warnings: z.array(z.string())
}).refine(value => value.wins <= value.games);
export const CreateScenarioSchema = z.object({
  teamAId: IdSchema,
  teamBId: IdSchema,
  cutoffAt: z.string().datetime(),
  scheduledAt: z.string().datetime().optional(),
  radiantSlot: ScenarioSlotSchema.nullable().optional()
}).refine(value => value.teamAId !== value.teamBId, { message: 'Teams must differ' });
export type CreateScenario = z.infer<typeof CreateScenarioSchema>;

export const OwnerLoginSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9_.-]{3,120}$/);
export const OwnerPasswordSchema = z.string().min(12).max(128);
export const LoginSchema = z.object({ login: OwnerLoginSchema, password: z.string().min(1).max(128) }).strict();
export const OwnerSchema = z.object({ id: z.uuid(), login: OwnerLoginSchema });
export const AuthResponseSchema = z.object({
  owner: OwnerSchema,
  expiresAt: z.iso.datetime(),
  csrfToken: z.string().min(1).max(512)
});
export type AuthResponse = z.infer<typeof AuthResponseSchema>;
export * from './roster.js';
export * from './player-hero.js';
export * from './strength.js';
export * from './sample.js';
export * from './patch-history.js';
export * from './compare.js';
export * from './scenario.js';
export * from './draft.js';
export * from './hero-matchups.js';
export * from './scenario-report.js';
export * from './dataset-build.js';
export * from './corpus-audit.js';
export * from './corpus-quality.js';
export * from './series-provision.js';
export * from './dataset-audit.js';
export * from './identity-provision.js';
export * from './upcoming.js';
export * from './schedule-pages.js';
export * from './tier1-scopes.js';
export * from './upcoming-evidence.js';
export * from './history-refresh.js';
export * from './patch-diagnostics.js';
export * from './prospective-patch.js';
export * from './research-elo.js';
export * from './research-plan.js';
export * from './v1-data.js';
export * from './research-execution.js';
export * from './v1-release-plan.js';
export * from './evaluation-discovery.js';
export * from './evaluation-details.js';
export * from './research-evidence.js';
export * from './research-journal.js';
export * from './v1-features.js';
export * from './v1-candidate.js';
export * from './v1-release-evidence.js';
export * from './v1-release-evaluation.js';
export * from './v1-executable-freeze.js';
export * from './v1-registry.js';
export * from './v1-runtime.js';
export * from './v1-forecast.js';
export * from './v1-journal.js';
export * from './v1-journal-view.js';
export * from './v1-prediction-view.js';

export * from './v1-target-lifecycle.js';
export * from './v1-journal-v2.js';
export * from './v1-schedule-target.js';
export * from './v1-schedule-result.js';
export * from './v1-scheduled-view.js';
export * from './v1-scheduled-result-view.js';
export * from './v1-scheduled-lifecycle.js';
export * from './v1-journal-v3.js';
export * from './v1-model-readiness.js';
export * from './role-suggestions.js';
export * from './role-profiles.js';
export * from './roster-catalogue.js';
export * from './player-history.js';
export * from './schedule-freshness.js';
export * from './managed-import.js';
export * from './ranked-practice.js';
export * from './ranked-context.js';
export * from './v1-retest-registry.js';
export * from './v1-retest-activation.js';
export * from './preparation-authority.js';
