import {AccountRoleReportSchema,type AccountRoleReport} from './account-role-contract.js';
/** Current provider estimates only. Never an owner confirmation or historical role fact. */
export function automaticAccountRoles(accounts:readonly string[],revision:number,input:AccountRoleReport|null){
 const parsed=AccountRoleReportSchema.safeParse(input);
 if(!parsed.success)return null;
 const r=parsed.data;
 if(r.status!=='ready'||r.reason!==null||r.revision!==revision||accounts.length!==5||new Set(accounts).size!==5||
  new Set(r.players.map(p=>p.accountId)).size!==5||r.players.some(p=>!accounts.includes(p.accountId))||
  new Set(r.players.map(p=>p.rolePos)).size!==5)return null;
 for(const p of r.players){
  if(p.rolePos===null||p.reasons.length||p.n<3||p.n>20||p.evidence.length!==p.n||new Set(p.evidence.map(e=>e.mapId)).size!==p.n||
   p.evidence.some(e=>e.startedAt<r.fromAt||e.startedAt>=r.checkedAt||e.fetchedAt>r.checkedAt))return null;
  const counts=[1,2,3,4,5].map(role=>p.evidence.filter(e=>e.rolePos===role).length),max=Math.max(...counts);
  if(counts.some((n,i)=>n!==p.distribution[i])||max!==p.topCount||counts.filter(n=>n===max).length!==1||counts[p.rolePos-1]!==max)return null;
 }
 return accounts.map(accountId=>({accountId,rolePos:r.players.find(p=>p.accountId===accountId)!.rolePos!}));
}
