import {z} from 'zod';
import {SelectedPlayerHistoryRequestSchema,PlayerHistoryResponseSchema,CatalogIdSchema} from '@dota/contracts';
export const comparisonHistoryOptions={windowDays:365,maxMaps:25} as const;
export const minimumComparisonHistory=5;
// Operational refresh cadence, not a model-quality or patch-coverage threshold.
export const comparisonHistoryFreshnessMs=24*60*60*1000;
export function comparisonHistoryIsStale(latestMaps:readonly (string|null)[],lastSearchAt:string|null,checkedAt:string){
 const now=Date.parse(checkedAt);
 const recent=(value:string|null)=>value!==null&&Number.isFinite(Date.parse(value))&&Date.parse(value)<=now&&now-Date.parse(value)<comparisonHistoryFreshnessMs;
 return !recent(lastSearchAt)&&(latestMaps.length!==5||latestMaps.some(value=>!recent(value)));
}
export const needsComparisonHistory=(counts:readonly (number|null)[])=>counts.length!==5||counts.some(n=>n===null||n<minimumComparisonHistory);
export const ComparisonHistoryRequestSchema=z.object({lineupA:SelectedPlayerHistoryRequestSchema.shape.playerIds,lineupB:SelectedPlayerHistoryRequestSchema.shape.playerIds,cutoffAt:z.iso.datetime().optional()}).strict()
 .refine(v=>new Set([...v.lineupA,...v.lineupB]).size===10,'Ten distinct canonical players required');
export type ComparisonHistoryRequest=z.infer<typeof ComparisonHistoryRequestSchema>;
export const ComparisonHistoryResponseSchema=z.object({policyVersion:z.enum(['comparison-history-v1','comparison-history-v2']),checkedAt:z.iso.datetime(),minimumMaps:z.literal(5),
 options:z.object({windowDays:z.literal(365),maxMaps:z.literal(25)}),
 groups:z.array(z.object({slot:z.enum(['A','B']),playerIds:SelectedPlayerHistoryRequestSchema.shape.playerIds,
 coverage:z.array(z.object({playerId:CatalogIdSchema,nRaw:z.number().int().nonnegative()})).length(5).nullable(),
 state:z.enum(['covered','queued','running','completed','partial','error','unavailable','historical']),history:PlayerHistoryResponseSchema.nullable(),message:z.string().max(500)})).length(2)}).strict();
export type ComparisonHistoryResponse=z.infer<typeof ComparisonHistoryResponseSchema>;
