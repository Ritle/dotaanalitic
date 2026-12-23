import {createHash} from 'node:crypto';
import {sql,type Db} from '@dota/db';
import type {PreparationScope} from '@dota/contracts';

// Only combined stage saves share an immutable request UUID across both records.
export function stageCheckKey(scope:PreparationScope,requestId:string,teamId:string,binding:number,roles:number){
 return createHash('sha256').update(JSON.stringify(['stage-check-v1',scope.tournamentId,scope.providerTeamId,
  requestId.toLowerCase(),teamId,binding,roles])).digest('hex');
}

export async function currentStageCheck(db:Db,owner:string,scope:PreparationScope){
 const {tournamentId,providerTeamId}=scope;
 const [row]=(await sql<{request_id:string;team_id:string;binding_revision:number;role_revision:number}>`
  WITH b AS (
   SELECT request_id,team_id,revision FROM expected_roster_catalogue_bindings
   WHERE owner_user_id=${owner}::uuid AND provider_team_id=${providerTeamId}
     AND binding#>>'{source,tournamentId}'=${tournamentId}
   ORDER BY revision DESC LIMIT 1
  )
  SELECT b.request_id,b.team_id::text,b.revision AS binding_revision,t.revision AS role_revision
  FROM b CROSS JOIN LATERAL (
    SELECT owner_user_id,request_id,revision,request FROM owner_lineup_templates
    WHERE team_id=b.team_id AND request#>>'{scope,tournamentId}'=${tournamentId}
      AND request#>>'{scope,providerTeamId}'=${providerTeamId}
    ORDER BY revision DESC LIMIT 1
  ) t WHERE t.owner_user_id=${owner}::uuid AND t.request_id=b.request_id
    AND t.request#>>'{scope,bindingRevision}'=b.revision::text`.execute(db)).rows;
 if(!row)return null;
 return {key:stageCheckKey(scope,row.request_id,row.team_id,row.binding_revision,row.role_revision),
  bindingRevision:row.binding_revision,roleRevision:row.role_revision};
}
