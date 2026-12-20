import {z} from 'zod';
/** Current installed product capabilities, not the legacy map registry or per-match eligibility.
 * A production release needs its own contract change and validated activation path. */
export const PredictionModesSchema=z.object({
 checkedAt:z.iso.datetime({precision:3}),
 series:z.object({
  stage:z.literal('pre_match'),targetUnit:z.literal('series'),
  bestOf:z.tuple([z.literal(1),z.literal(3),z.literal(5)]),
  status:z.literal('unavailable'),reason:z.literal('SERIES_MODEL_NOT_VALIDATED'),
 }).strict(),
 postDraft:z.object({
  stage:z.literal('post_draft'),targetUnit:z.literal('map'),requiredDistinctHeroes:z.literal(10),
  status:z.literal('unavailable'),reason:z.literal('POST_DRAFT_MODEL_NOT_RELEASED'),
 }).strict(),
}).strict();
