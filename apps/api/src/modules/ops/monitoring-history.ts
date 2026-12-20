import {createHash} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {createDatabase,sql,type Db} from '@dota/db';
import {MonitorSnapshotSchema,monitorPollOverdue,type MonitorSnapshot} from '../../../../../packages/contracts/dist/monitoring.js';
import {MonitoringHistoryEventSchema,MonitoringHistoryQuerySchema,MonitoringHistoryResponseSchema} from '../../../../../packages/contracts/dist/monitoring-history.js';
type Health='ok'|'problem'|'unknown'|'closed';
function monitor(snapshot:MonitorSnapshot):{health:Health;detail:'no_problem'|'timer_inactive'|'timer_failed'|'service_failed'|'receipt_invalid'|'poll_overdue'|'unknown'}{
 if(snapshot.receiptError)return {health:'problem',detail:'receipt_invalid'};
 if(snapshot.timer==='failed')return {health:'problem',detail:'timer_failed'};
 if(snapshot.timer==='inactive'||snapshot.enabled===false)return {health:'problem',detail:'timer_inactive'};
 if(snapshot.service==='failed')return {health:'problem',detail:'service_failed'};
 if(monitorPollOverdue(snapshot,Date.parse(snapshot.observedAt)))return {health:'problem',detail:'poll_overdue'};
 if(snapshot.timer!=='active'||snapshot.enabled!==true||snapshot.service==='unknown')return {health:'unknown',detail:'unknown'};
 return {health:snapshot.lastPoll?.status==='closed'&&snapshot.lastPoll.editions.every(e=>e.health==='closed')?'closed':'ok',detail:'no_problem'};
}
const keys=['fissure-2027-january','dreamleague-31'] as const;
const tuple=(s:MonitorSnapshot)=>JSON.stringify([s.timer,s.enabled,s.service,s.receiptError,monitorPollOverdue(s,Date.parse(s.observedAt))]);
const editionTuple=(s:MonitorSnapshot|undefined,key:string)=>{
 const r=s?.lastPoll?.editions.find(r=>r.key===key);
 return JSON.stringify(r?[r.health,r.provider,r.organizer,r.stages,r.meetings,r.pairs]:null);
};
const kind=(previous:Health|null,current:Health)=>{
 if(previous===null)return 'started' as const;
 if(current==='problem')return 'error' as const;
 if(previous==='problem'&&current==='ok')return 'recovered' as const;
 return current==='closed'?'closed' as const:'changed' as const;
};
export function historyEvent(id:string,recordedAt:string,current:MonitorSnapshot,previous?:MonitorSnapshot){
 const changes=[];
 if(!previous||tuple(current)!==tuple(previous)){
  const now=monitor(current),before=previous?monitor(previous).health:null;
  changes.push({target:'monitor',kind:kind(before,now.health),previous:before,current:now.health,detail:now.detail});
 }
 for(const key of keys){
  if(previous&&editionTuple(previous,key)===editionTuple(current,key))continue;
  const health=(s?:MonitorSnapshot):Health=>{
   const row=s?.lastPoll?.editions.find(r=>r.key===key);
   return !row?'unknown':row.health==='incomplete'?'problem':row.health;
  };
  const now=health(current),before=previous?health(previous):null;
  changes.push({target:key,kind:kind(before,now),previous:before,current:now,
   detail:now==='problem'?'source_problem':now==='unknown'?'unknown':'source_changed'});
 }
 return MonitoringHistoryEventSchema.parse({id,observedAt:current.observedAt,recordedAt,changes});
}
function snapshot(text:string,digest:string){
 if(text.length>16384||createHash('sha256').update(text).digest('hex')!==digest)throw Error('history_integrity');
 return MonitorSnapshotSchema.parse(JSON.parse(text));
}
export async function readMonitoringHistory(db:Db,beforeId?:string,now=new Date()){
 const {beforeId:cursor}=MonitoringHistoryQuerySchema.parse({beforeId});
 const rows=await db.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  await sql`SET LOCAL statement_timeout='3s'`.execute(tx);
  return (await sql<{id:string;payload_text:string;payload_sha256:string;recorded_at:string;
   previous_text:string|null;previous_sha256:string|null}>`
   SELECT h.id::text,h.payload_text,h.payload_sha256,
    to_char(h.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at,
    p.payload_text AS previous_text,p.payload_sha256 AS previous_sha256
   FROM h2_monitor.history h LEFT JOIN h2_monitor.history p ON p.id=h.previous_id
   ${cursor?sql`WHERE h.id<${cursor}::bigint`:sql``}
   ORDER BY h.id DESC LIMIT 26
  `.execute(tx)).rows;
 });
 const items=rows.slice(0,25).map(r=>{
  const current=snapshot(r.payload_text,r.payload_sha256);
  if(Date.parse(r.recorded_at)>now.getTime()+30000||Date.parse(current.observedAt)>now.getTime()+30000||
    Date.parse(current.observedAt)>Date.parse(r.recorded_at)+30000)throw Error('history_clock_invalid');
  return historyEvent(r.id,r.recorded_at,current,r.previous_text===null?undefined:snapshot(r.previous_text,r.previous_sha256!));
 });
 return MonitoringHistoryResponseSchema.parse({status:'available',readAt:now.toISOString(),items,
  nextBeforeId:rows.length>25?items.at(-1)!.id:null});
}
export function registerMonitoringHistory(app:FastifyInstance,url?:string){
 app.get('/api/v1/monitoring/history',async(request,reply)=>{
  if(request.ownerSession?.role!=='owner')
   return reply.code(403).send({error:{code:'OWNER_REQUIRED',message:'История источников доступна владельцу.',requestId:request.id}});
  const query=MonitoringHistoryQuerySchema.safeParse(request.query);
  if(!query.success)return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Проверьте параметры истории.'}});
  if(!url)return {status:'unavailable',readAt:new Date().toISOString(),reason:'not_configured'};
  const db=createDatabase(url);
  try{return await readMonitoringHistory(db,query.data.beforeId);}
  catch{
   request.log.warn({event:'monitoring_history_unavailable'});
   return {status:'unavailable',readAt:new Date().toISOString(),reason:'history_unavailable'};
  }finally{await db.destroy();}
 });
}
