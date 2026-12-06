import {sql} from 'kysely';
import {CompareRequestSchema,type CompareRequest,type CompareReport} from '@dota/contracts';
import type {Db} from './index.js';
import {readProMapInventory} from './pro-map-reader.js';
import {readAccountEvidence} from './identity-repository.js';
import {comparisonAccountLinks} from './comparison-accounts.js';
import {readStrengthHistory} from './strength-repository.js';
import {buildCompareReport} from './compare-report.js';
import {reviewedQualifierIds,readCollectedQualifiers} from './compare-qualifiers.js';
export class CompareQueryError extends Error{}
export class CompareRepository{
  constructor(private readonly db:Db){}
  async report(request:CompareRequest,ownerId?:string){
    request=CompareRequestSchema.parse(request);const snapshotAt=new Date().toISOString(),cutoffAt=request.cutoffAt??snapshotAt,
      fromAt=request.fromAt??new Date(Math.max(0,Date.parse(cutoffAt)-90*86400000)).toISOString(),input={...request,fromAt,cutoffAt};
    if(cutoffAt>snapshotAt||fromAt>=cutoffAt)throw new CompareQueryError('invalid_compare_window');
    return this.db.transaction().setIsolationLevel('repeatable read').execute(async trx=>{
      const selectedIds=[input.teamAId,input.teamBId];
      const names=(await sql<{id:string;name:string;externalId:string|null}>`SELECT id,name,opendota_team_id AS "externalId" FROM teams WHERE id=ANY(${selectedIds}::bigint[])`.execute(trx)).rows;
      if(names.length!==2)return null;
      const historyOrganizations=new Map<string,NonNullable<CompareReport['teamA']['historyOrganization']>>();
      if(ownerId){
        const {rows}=await sql<{
          selectedId:string;teamId:string;name:string;externalTeamId:string;decisionId:string;confirmedAt:Date
        }>`
          SELECT catalogue.team_id AS "selectedId", history.id AS "teamId", history.name,
            decision.opendota_team_id AS "externalTeamId", decision.decision_id AS "decisionId",
            decision.confirmed_at AS "confirmedAt"
          FROM provider_team_catalogue catalogue
          JOIN tournament_history_organizations decision ON decision.panda_team_id=catalogue.external_team_id
          JOIN teams history ON history.opendota_team_id=decision.opendota_team_id
          WHERE catalogue.provider='pandascore' AND catalogue.team_id=ANY(${selectedIds}::bigint[])
            AND catalogue.recorded_at<=${cutoffAt}::timestamptz AND decision.confirmed_at<=${cutoffAt}::timestamptz
            AND decision.owner_user_id=${ownerId}::uuid AND decision.revoked_at IS NULL
        `.execute(trx);
        for(const {selectedId,confirmedAt,...history} of rows){
          historyOrganizations.set(selectedId,{...history,provider:'opendota',confirmedAt:confirmedAt.toISOString()});
        }
        if(input.stage){
          const {tournamentId,providerTeamAId,providerTeamBId}=input.stage;
          const stageRows=await sql<{selectedId:string;teamId:string;name:string;externalTeamId:string;decisionId:string;confirmedAt:Date}>`
            SELECT side.local_id AS "selectedId", t.id AS "teamId", t.name, h.opendota_team_id AS "externalTeamId",
              h.decision_id AS "decisionId", h.confirmed_at AS "confirmedAt"
            FROM (VALUES (${input.teamAId}::bigint,${providerTeamAId}::bigint),
                         (${input.teamBId}::bigint,${providerTeamBId}::bigint)) side(local_id,panda_id)
            JOIN stage_history_organizations h ON h.panda_team_id=side.panda_id AND h.tournament_id=${tournamentId}
            JOIN teams t ON t.opendota_team_id=h.opendota_team_id
            WHERE h.owner_user_id=${ownerId}::uuid AND h.confirmed_at<=${cutoffAt}::timestamptz
              AND (h.revoked_at IS NULL OR h.revoked_at>${cutoffAt}::timestamptz)
              AND (EXISTS (SELECT 1 FROM provider_team_catalogue c WHERE c.provider='pandascore'
                    AND c.external_team_id=side.panda_id AND c.team_id=side.local_id AND c.recorded_at<=${cutoffAt}::timestamptz)
                OR side.local_id=(SELECT b.team_id FROM expected_roster_catalogue_bindings b
                    WHERE b.owner_user_id=h.owner_user_id AND b.provider_team_id=side.panda_id AND b.recorded_at<=${cutoffAt}::timestamptz
                    ORDER BY b.revision DESC LIMIT 1))`.execute(trx);
          for(const {selectedId,confirmedAt,...history} of stageRows.rows){
            historyOrganizations.set(selectedId,{...history,provider:'opendota',confirmedAt:confirmedAt.toISOString()});
          }
        }
      }
      const historyIds=selectedIds.map(id=>historyOrganizations.get(id)?.teamId??id);
      if(historyIds[0]===historyIds[1])throw new CompareQueryError('same_compare_organization');
      const ids=[...input.lineupA,...input.lineupB].flatMap(p=>p.playerId??[]);
      if((await sql`SELECT id FROM players WHERE id=ANY(${ids}::bigint[])`.execute(trx)).rows.length!==ids.length)throw new CompareQueryError('unknown_compare_player');
      const links=await comparisonAccountLinks(trx,ids,cutoffAt);
      const representatives=new Map<string,string>();
      for(const root of new Set(links.map(l=>l.primaryId))){
        const group=[root,...links.filter(l=>l.primaryId===root).map(l=>l.additionalId)];
        const selected=ids.filter(id=>group.includes(id));
        if(selected.length!==1)throw new CompareQueryError('duplicate_comparison_account');
        for(const member of group)representatives.set(member,selected[0]!);
      }
      const historyPlayers=[...new Set([...ids,...representatives.keys()])];
      const inventory=await readProMapInventory(trx,sql`TRUE`,fromAt,cutoffAt,snapshotAt,{includeReviewedTeams:true});
      if(!inventory)return {status:'unavailable' as const,reason:'WINDOW_TOO_LARGE' as const,maxCandidates:5000 as const,message:'В периоде больше 5000 карт. Уточните начало истории.'};
      const accounts=(await sql<{account:string}>`SELECT external_account_id AS account FROM player_account_evidence WHERE player_id=ANY(${historyPlayers}::bigint[])
        UNION SELECT external_account_id FROM player_external_accounts WHERE player_id=ANY(${historyPlayers}::bigint[])
        UNION SELECT opendota_account_id::text FROM players WHERE id=ANY(${historyPlayers}::bigint[]) AND opendota_account_id IS NOT NULL`.execute(trx)).rows.map(r=>r.account);
      const extra=await readAccountEvidence(trx,accounts),evidence=[...new Map([...inventory.evidence,...extra].map(e=>[e.observationId,e])).values()];
      const teams=names.flatMap(n=>historyOrganizations.get(n.id)?.externalTeamId??n.externalId??[]);
      const collected=teams.length?await readCollectedQualifiers(trx,teams,fromAt,cutoffAt,snapshotAt):[];
      const leagueFilter=input.leagueId ? (await sql<{external:string|null}>`SELECT opendota_league_id AS external FROM leagues
        WHERE id=${input.leagueId}`.execute(trx)).rows[0]?.external??null : undefined;
      const excluded=(await sql<{id:string}>`SELECT id FROM matches WHERE id=ANY(${reviewedQualifierIds}::bigint[])
        AND (is_pro IS TRUE OR ingest_state='conflict')`.execute(trx)).rows;
      return buildCompareReport(input,snapshotAt,inventory.candidates,evidence,inventory.registry,inventory.identityRevision,new Map(names.map(n=>[n.id,n.name])),
        await readStrengthHistory(trx,cutoffAt,snapshotAt),historyOrganizations,
        {externalTeams:new Map(names.map(row=>[row.id,row.externalId])),leagueFilter,excludedIds:new Set(excluded.map(row=>row.id)),collected},
        representatives,links.map(l=>({id:l.id,primaryId:l.primaryId,additionalId:l.additionalId,accountId:l.accountId,sourceUrl:l.sourceUrl,confirmedAt:l.confirmedAt.toISOString()})));
    });
  }
}
