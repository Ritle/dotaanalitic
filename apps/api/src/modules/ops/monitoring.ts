import {createHash} from 'node:crypto';
import {registerMonitoringHistory} from './monitoring-history.js';
import type {FastifyInstance} from 'fastify';
import {createDatabase,sql,type Db} from '@dota/db';
import {MonitorSnapshotSchema,MonitoringResponseSchema,monitorPollOverdue,type MonitoringResponse} from '../../../../../packages/contracts/dist/monitoring.js';

export async function readMonitoring(db:Db,now=new Date()):Promise<MonitoringResponse>{
 const readAt=now.toISOString();
 const row=await db.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  await sql`SET LOCAL statement_timeout='3s'`.execute(tx);
  const {rows:[record]}=await sql<{payload_text:string;payload_sha256:string}>`
   SELECT payload_text,payload_sha256 FROM h2_monitor.status WHERE singleton
  `.execute(tx);
  return record;
 });
 if(!row||row.payload_text.length>16384||
   createHash('sha256').update(row.payload_text).digest('hex')!==row.payload_sha256)throw Error('monitor_status_unavailable');
 const snapshot=MonitorSnapshotSchema.parse(JSON.parse(row.payload_text));
 const observed=Date.parse(snapshot.observedAt),poll=snapshot.lastPoll?Date.parse(snapshot.lastPoll.checkedAt):null;
 if(observed>now.getTime()+30000||poll!==null&&poll>observed+30000||
   snapshot.lastSuccessfulAt&&(Date.parse(snapshot.lastSuccessfulAt)>observed+30000||
    poll!==null&&Date.parse(snapshot.lastSuccessfulAt)>poll))throw Error('monitor_clock_invalid');
 return MonitoringResponseSchema.parse({status:'available',readAt,snapshot,
  publicationStale:now.getTime()-observed>180000,
  pollOverdue:monitorPollOverdue(snapshot,now.getTime())});
}
export function registerMonitoring(app:FastifyInstance,url?:string){
 registerMonitoringHistory(app,url);
 let pending:Promise<MonitoringResponse>|undefined;
 let previous:{at:number;value:MonitoringResponse}|undefined;
 app.get('/api/v1/monitoring',async(request,reply)=>{
  if(request.ownerSession?.role!=='owner')
   return reply.code(403).send({error:{code:'OWNER_REQUIRED',message:'Состояние источников доступно владельцу.',requestId:request.id}});
  if(!url)return {status:'unavailable',reason:'not_configured',readAt:new Date().toISOString()};
  if(previous&&Date.now()-previous.at<10000)return previous.value;
  pending??=(async()=>{
   const db=createDatabase(url);
   try{return await readMonitoring(db);}
   catch{
    request.log.warn({event:'monitoring_read_unavailable'});
    return {status:'unavailable',reason:'status_unavailable',readAt:new Date().toISOString()} as const;
   }finally{await db.destroy();}
  })().then(value=>{previous={at:Date.now(),value};return value;}).finally(()=>{pending=undefined;});
  return pending;
 });
}
