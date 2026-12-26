import {createHash} from 'node:crypto';
import {sql,type Db} from '@dota/db';
import type {AccountFive} from './account-five-contract.js';
import {AccountRoleReportSchema,accountRoleFrequency} from './account-role-contract.js';
const key=(ids:string[])=>JSON.stringify([...ids].sort());
/** null means the shared worker has not been installed, not an empty or expired cache. */
export async function readSharedAccountRoles(db:Db,current:AccountFive){
 const ids=current.players.map(p=>p.accountId);
 const empty=(reason:string)=>accountRoleFrequency(ids,current.revision,[],new Date().toISOString(),0,reason);
 try{
  const [present]=(await sql<{present:boolean}>`SELECT to_regclass('preparation_authority.account_role_jobs') IS NOT NULL present`.execute(db)).rows;
  if(!present?.present)return null;
  const [row]=(await sql<{report_text:string|null;report_sha256:string|null;checked_at:Date|null;expires_at:Date|null;now:Date}>`
   SELECT report_text,report_sha256,checked_at,expires_at,clock_timestamp() now
   FROM preparation_authority.account_role_jobs WHERE accounts=${key(ids)}::jsonb`.execute(db)).rows;
  if(!row?.report_text||!row.checked_at||!row.expires_at)return empty('shared_pending');
  if(row.checked_at>row.now||row.expires_at<=row.now||row.expires_at.getTime()>row.checked_at.getTime()+3600000)return empty('shared_stale');
  if(createHash('sha256').update(row.report_text).digest('hex')!==row.report_sha256)return empty('shared_invalid');
  const report=AccountRoleReportSchema.parse(JSON.parse(row.report_text));
  if(key(report.players.map(p=>p.accountId))!==key(ids)||report.checkedAt!==row.checked_at.toISOString()||
   report.fromAt!==new Date(row.checked_at.getTime()-60*86400000).toISOString()||
   report.players.some(p=>p.evidence.some(e=>e.fetchedAt>report.checkedAt||e.startedAt>=report.checkedAt||e.startedAt<report.fromAt)))return empty('shared_invalid');
  // The cache belongs to the account set; owner revision is checked by the caller before and after this read.
  return {...report,revision:current.revision,players:ids.map(id=>report.players.find(p=>p.accountId===id)!)};
 }catch{return empty('shared_unavailable');}
}
