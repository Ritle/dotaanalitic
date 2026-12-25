import {sql} from '../../../packages/db/dist/index.js';
import {accountFiveReadiness} from '../../../apps/api/dist/modules/upcoming/account-five-readiness.js';

// Must run inside prepareTeam's transaction. Serialize with the owner's same-scope writer.
export async function inspectAccountFive(tx,scope,receiptId){
 if(!tx.isTransaction)throw Error('account_five_transaction_required');
 await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'account-five:'+scope.tournamentId+':'+scope.providerTeamId},0))`.execute(tx);
 const [row]=(await sql`SELECT revision,selection,recorded_at,clock_timestamp() AS checked
  FROM preparation_authority.account_five_selections WHERE tournament_id=${scope.tournamentId}
  AND provider_team_id=${scope.providerTeamId} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows;
 if(!row)return null;
 const [receipt]=(await sql`SELECT body,digest,fetched_at,recorded_at FROM preparation_authority.worker_rosters
  WHERE stage=${scope.tournamentId} AND id=${receiptId}
  AND id=(SELECT max(id) FROM preparation_authority.worker_rosters WHERE stage=${scope.tournamentId})`.execute(tx)).rows;
 const selection={...row.selection,revision:row.revision,recordedAt:row.recorded_at.toISOString()};
 const result=accountFiveReadiness({tournamentId:scope.tournamentId,teamId:scope.providerTeamId},selection,
  receipt?{body:receipt.body,digest:receipt.digest,fetchedAt:receipt.fetched_at.toISOString(),recordedAt:receipt.recorded_at.toISOString()}:null,row.checked);
 if(!result)throw Error('invalid_account_five');
 const [overlap]=(await sql`SELECT EXISTS(SELECT 1 FROM (
  SELECT DISTINCT ON(provider_team_id) provider_team_id,selection FROM preparation_authority.account_five_selections
  WHERE tournament_id=${scope.tournamentId} ORDER BY provider_team_id,revision DESC
 ) other CROSS JOIN LATERAL jsonb_array_elements(other.selection->'players') p
 WHERE other.provider_team_id<>${scope.providerTeamId} AND p->>'accountId' IN
  (SELECT v->>'accountId' FROM jsonb_array_elements(${JSON.stringify(row.selection)}::jsonb->'players') v)) AS found`.execute(tx)).rows;
 if(overlap.found){result.status='review';result.reasons=['entrant_overlap'];}
 return {...result,revision:row.revision,accounts:result.status==='ready'||result.reasons.length===1&&result.reasons[0]==='roles_missing'
  ?selection.players.map(p=>p.accountId).sort():null};
}
