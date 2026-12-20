import {z} from 'zod';
const clock=z.iso.datetime({offset:true});
const sourceCode=z.string().regex(/^[a-z][a-z0-9_]{0,79}$/);
export const MonitorSnapshotSchema=z.strictObject({
 format:z.literal('h2-monitor-status-v1'),observedAt:clock,
 timer:z.enum(['active','inactive','failed','unknown']),enabled:z.boolean().nullable(),nextAt:clock.nullable(),
 service:z.enum(['success','failed','unknown']),receiptError:z.boolean(),
 lastSuccessfulAt:clock.nullable(),
 lastPoll:z.strictObject({
  checkedAt:clock,sha256:z.string().regex(/^[a-f0-9]{64}$/),
  status:z.enum(['unchanged','changed','incomplete','closed']),
  editions:z.array(z.strictObject({
   key:z.enum(['fissure-2027-january','dreamleague-31']),
   health:z.enum(['ok','incomplete','closed']),provider:sourceCode,organizer:sourceCode,
   stages:z.number().int().nonnegative().nullable(),meetings:z.number().int().nonnegative().nullable(),
   pairs:z.number().int().nonnegative().nullable(),
  })).length(2).refine(rows=>new Set(rows.map(r=>r.key)).size===2),
 }).nullable(),
});
export const MonitoringResponseSchema=z.discriminatedUnion('status',[
 z.strictObject({status:z.literal('unavailable'),readAt:clock,reason:z.enum(['not_configured','status_unavailable'])}),
 z.strictObject({status:z.literal('available'),readAt:clock,publicationStale:z.boolean(),pollOverdue:z.boolean(),
  snapshot:MonitorSnapshotSchema}),
]);
export type MonitoringResponse=z.infer<typeof MonitoringResponseSchema>;
export type MonitorSnapshot=z.infer<typeof MonitorSnapshotSchema>;
export function monitorPollOverdue(snapshot:MonitorSnapshot,now:number){
 if(snapshot.lastPoll?.status==='closed'&&snapshot.lastPoll.editions.every(e=>e.health==='closed'))return false;
 return !snapshot.lastPoll||now-Date.parse(snapshot.lastPoll.checkedAt)>3900000;
}
