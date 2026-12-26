import {accountRoleFrequency} from '../../apps/api/src/modules/upcoming/account-role-contract';
/** Synthetic positional evidence for isolated tests only. */
export function syntheticRoleReport(accounts:string[],revision=1,checkedAt=new Date().toISOString(),positions=[1,2,3,4,5]){
 return accountRoleFrequency(accounts,revision,Array.from({length:3},(_,i)=>({
  map:{id:String(910001+i),leagueId:'1',startedAt:new Date(Date.parse(checkedAt)-(i+1)*86400000).toISOString(),
   players:accounts.map((accountId,slot)=>({accountId,slot,heroId:slot+1}))},
  roles:accounts.map((accountId,k)=>({accountId,rolePos:positions[k]!})),fetchedAt:checkedAt,sha256:'b'.repeat(64),
 })),checkedAt,3);
}
