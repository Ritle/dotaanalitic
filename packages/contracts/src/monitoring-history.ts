import {z} from 'zod';
const clock=z.iso.datetime({offset:true});
export const MonitoringHistoryIdSchema=z.string().regex(/^[1-9]\d{0,18}$/)
 .refine(value=>BigInt(value)<=9223372036854775807n);
export const MonitoringHistoryQuerySchema=z.strictObject({beforeId:MonitoringHistoryIdSchema.optional()});
const health=z.enum(['ok','problem','unknown','closed']);
export const MonitoringHistoryEventSchema=z.strictObject({
 id:MonitoringHistoryIdSchema,observedAt:clock,recordedAt:clock,
 changes:z.array(z.strictObject({
  target:z.enum(['monitor','fissure-2027-january','dreamleague-31']),
  kind:z.enum(['started','error','recovered','changed','closed']),
  previous:health.nullable(),current:health,
  detail:z.enum(['no_problem','timer_inactive','timer_failed','service_failed','receipt_invalid','poll_overdue','unknown','source_problem','source_changed']),
 })).min(1).max(3),
});
export const MonitoringHistoryResponseSchema=z.discriminatedUnion('status',[
 z.strictObject({status:z.literal('available'),readAt:clock,
  items:z.array(MonitoringHistoryEventSchema).max(25),nextBeforeId:MonitoringHistoryIdSchema.nullable()}),
 z.strictObject({status:z.literal('unavailable'),readAt:clock,reason:z.enum(['not_configured','history_unavailable'])}),
]);
export type MonitoringHistoryEvent=z.infer<typeof MonitoringHistoryEventSchema>;
