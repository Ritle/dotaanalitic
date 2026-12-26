import {randomUUID,createHash} from 'node:crypto';
import {sql,RoleProfileRepository} from '../../../packages/db/dist/index.js';
import {RoleProfileSourceError} from '../../../packages/ingestion/dist/index.js';
import {accountRoleFrequency,AccountRoleReportSchema} from '../../../apps/api/dist/modules/upcoming/account-role-contract.js';
import {readAccountRoleMaps,sampleRoleMaps} from '../../../apps/api/dist/modules/upcoming/account-role-service.js';
import {AccountRoleSource} from '../../../apps/api/dist/modules/upcoming/account-role-source.js';

const active=sql`SELECT DISTINCT d.accounts FROM preparation_authority.current_history_demands d
 JOIN LATERAL (SELECT selection FROM preparation_authority.account_five_selections
  WHERE tournament_id=d.stage AND provider_team_id=d.provider_team_id ORDER BY revision DESC LIMIT 1) a ON true
 WHERE a.selection->'roles' IS NULL OR a.selection->'roles'='null'::jsonb`;

export function sharedRoleSource(db,token,fetcher){
 const quota=new RoleProfileRepository(db);
 return new AccountRoleSource(token,{
  beforeRequest:async()=>{if(await quota.claimStratz())throw new RoleProfileSourceError('source_rate_limited');},
  observe:async(status,retry,headers)=>quota.blockStratz(Math.max(
   status===401||status===403?3600000:status===429?retry??60000:status>=500?retry??10000:0,
   headers.get('x-ratelimit-remaining-minute')==='0'?60000:0,
   headers.get('x-ratelimit-remaining-day')==='0'?86400000-Date.now()%86400000:0))
 },fetcher);
}

// One account set per timer tick, including all stages that reuse it. Network never holds a transaction.
export async function refreshAccountRoles(db,archive,source){
 if(!source)return {status:'disabled'};
 const token=randomUUID();
 const task=await db.transaction().execute(async tx=>{
  await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
  await sql`SET LOCAL statement_timeout='5s'`.execute(tx);
  await sql`INSERT INTO preparation_authority.account_role_jobs(accounts) ${active} ON CONFLICT DO NOTHING`.execute(tx);
  const [row]=(await sql`UPDATE preparation_authority.account_role_jobs SET lease_token=${token}::uuid,
   lease_until=clock_timestamp()+interval '60 seconds'
   WHERE accounts=(SELECT j.accounts FROM preparation_authority.account_role_jobs j
    WHERE j.next_at<=clock_timestamp() AND j.lease_until<=clock_timestamp() AND j.accounts IN (${active})
    ORDER BY j.next_at,j.accounts LIMIT 1 FOR UPDATE SKIP LOCKED)
   RETURNING accounts`.execute(tx)).rows;
  return row;
 });
 if(!task)return {status:'idle'};
 const ids=task.accounts;
 if(!Array.isArray(ids)||ids.length!==5||new Set(ids).size!==5||ids.some(id=>typeof id!=='string'||!/^\d+$/.test(id)))throw Error('invalid_role_accounts');
 let maps=[],result={rows:[],reason:'archive_unavailable'};
 try{
  maps=await readAccountRoleMaps(archive,ids,new Date().toISOString(),true);
  result=await source.read(sampleRoleMaps(maps,ids));
 }catch{/* Preserve bounded retry, never persist an exception or credential. */}
 const report=AccountRoleReportSchema.parse(accountRoleFrequency(ids,1,result.rows,new Date().toISOString(),maps.length,result.reason));
 const ttl=report.reason?60:report.status==='ready'?3600:600;
 const text=JSON.stringify(report),digest=createHash('sha256').update(text).digest('hex');
 const saved=await sql`UPDATE preparation_authority.account_role_jobs SET report_text=${text},report_sha256=${digest},
  checked_at=${report.checkedAt}::timestamptz,expires_at=${report.checkedAt}::timestamptz+${ttl}*interval '1 second',
  next_at=${report.checkedAt}::timestamptz+${ttl}*interval '1 second',lease_token=NULL,lease_until='-infinity'
  WHERE accounts=${JSON.stringify(ids)}::jsonb AND lease_token=${token}::uuid AND lease_until>clock_timestamp()
   AND accounts IN (${active}) RETURNING accounts`.execute(db);
 // Owner may have saved roles/replaced the five during HTTP. The old response cannot update that decision.
 if(!saved.rows.length){
  await sql`UPDATE preparation_authority.account_role_jobs SET lease_token=NULL,lease_until='-infinity',
   next_at=clock_timestamp()+interval '1 minute' WHERE accounts=${JSON.stringify(ids)}::jsonb AND lease_token=${token}::uuid`.execute(db);
  return {status:'superseded'};
 }
 return {status:'completed',result:report.status,reason:report.reason,maps:report.sampledMaps};
}
