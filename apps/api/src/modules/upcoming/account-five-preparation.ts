import {sql,type Db} from '@dota/db';
import {AccountFivePreparationSchema,type AccountFive} from './account-five-contract.js';
import {accountFiveReadiness,type AccountFiveRosterReceipt} from './account-five-readiness.js';
import {automaticAccountRoles} from './account-role-application.js';
import type {AccountRoleReport} from './account-role-contract.js';
import {readSharedAccountRoles} from './account-role-shared.js';
import {readAccountFive} from './account-five-store.js';

/** Read-only current readiness; never owner confirmation or model admission. */
export function accountFivePreparation(current:AccountFive,receipt:AccountFiveRosterReceipt|null,now:Date,
 report:AccountRoleReport|null,overlap=false){
 const state=accountFiveReadiness({tournamentId:current.tournamentId,teamId:current.providerTeamId},current,receipt,now)!;
 const automatic=!current.roles&&report?automaticAccountRoles(current.players.map(p=>p.accountId),current.revision,report):null;
 if(overlap){state.status='review';state.reasons=['entrant_overlap'];}
 else if(automatic&&state.reasons.length===1&&state.reasons[0]==='roles_missing'){
  state.status='ready';state.reasons=[];
 }
 const ready=state.status==='ready';
 return AccountFivePreparationSchema.parse({...state,players:current.players.map(({accountId,name})=>({accountId,name})),
  basis:ready?(current.roles?'owner':'statistical'):null,
  ...(ready?{roles:current.roles??automatic}:{}),...(ready&&!current.roles?{report}:{}),
 });
}

export async function readAccountFivePreparation(db:Db,scope:{tournamentId:string;teamId:string}){
 const current=await readAccountFive(db,scope);
 if(!current)return null;
 // One consistent read of registration and cross-team account membership. No profile provisioning.
 const [row]=(await sql<{body:string|null;digest:string|null;fetched:Date|null;recorded:Date|null;now:Date;overlap:boolean}>`
  SELECT s.body,s.digest,s.fetched_at fetched,s.recorded_at recorded,clock_timestamp() now,
   EXISTS(SELECT 1 FROM (
    SELECT DISTINCT ON(provider_team_id) provider_team_id,selection FROM preparation_authority.account_five_selections
    WHERE tournament_id=${scope.tournamentId}::bigint ORDER BY provider_team_id,revision DESC
   ) other CROSS JOIN LATERAL jsonb_array_elements(other.selection->'players') p
   WHERE other.provider_team_id<>${scope.teamId}::bigint AND p->>'accountId'=ANY(${current.players.map(p=>p.accountId)}::text[])) overlap
  FROM (SELECT 1) singleton LEFT JOIN preparation_authority.current_snapshots s
   ON s.cache_key=${'tournament:'+scope.tournamentId}`.execute(db)).rows;
 if(!row)throw Error('account_preparation_unavailable');
 const report=current.roles?null:await readSharedAccountRoles(db,current);
 const result=accountFivePreparation(current,row.body&&row.digest&&row.fetched&&row.recorded?
  {body:row.body,digest:row.digest,fetchedAt:row.fetched.toISOString(),recordedAt:row.recorded.toISOString()}:null,row.now,report,row.overlap);
 if((await readAccountFive(db,scope))?.revision!==current.revision)
  return AccountFivePreparationSchema.parse({...result,status:'review',reasons:['account_five_changed'],basis:null,roles:undefined,report:undefined});
 return result;
}
