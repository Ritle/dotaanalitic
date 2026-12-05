import type {CompareRequest, GameRegistry, PlayerQualifierVerification} from '@dota/contracts';
import stages from './reviewed-qualifiers.json' with {type:'json'};
import playerStages from './reviewed-player-qualifiers.json' with {type:'json'};
import essenceStages from './reviewed-essence-i-stages.json' with {type:'json'};
import predatorStages from './reviewed-predator-league-stages.json' with {type:'json'};
import fissureStages from './reviewed-fissure-ep8-stages.json' with {type:'json'};
import fissureReplayStages from './reviewed-fissure-ep8-replay-stages.json' with {type:'json'};
import {resolvePatchAt} from './game-context.js';
import {sql} from 'kysely';
import type {Db} from './index.js';
import {readAccountEvidence} from './identity-repository.js';
import {resolveIdentity} from './identity.js';

type ReviewedStage=typeof stages[number];
type QualifierSide={teamId:string;accounts:string[]|null};
type QualifierMap=Omit<ReviewedStage['maps'][number],'radiant'|'dire'>&{radiant:QualifierSide;dire:QualifierSide};
export type QualifierStage=Omit<ReviewedStage,'maps'>&{maps:QualifierMap[]};
export async function readCollectedQualifiers(db:Db,teams:string[],fromAt:string,cutoffAt:string,snapshotAt:string){
  const {rows}=await sql<{stage:string;stageUrl:string;externalLeagueId:string;reviewed:Date;revision:string;map:QualifierStage['maps'][number]}>`
    SELECT s.label AS stage,s.bracket_url AS "stageUrl",s.league_id AS "externalLeagueId",c.verified_at AS reviewed,
      c.evidence->>'revision' AS revision,c.evidence->'map' AS map
    FROM closed_qualifier_candidates c JOIN closed_qualifier_stages s ON s.id=c.stage_id
    WHERE s.enabled AND c.status='verified' AND c.verified_at<=${snapshotAt}
      AND c.evidence#>>'{map,startedAt}'>=${fromAt} AND c.evidence#>>'{map,endedAt}'<${cutoffAt}
      AND (c.evidence#>>'{map,radiant,teamId}'=ANY(${teams}::text[]) OR c.evidence#>>'{map,dire,teamId}'=ANY(${teams}::text[]))
      AND NOT EXISTS(SELECT 1 FROM matches m WHERE m.id=c.match_id AND (m.is_pro IS TRUE OR m.ingest_state='conflict'))
    ORDER BY c.match_id`.execute(db);
  return rows.map(({reviewed,map,...s})=>({...s,reviewedAt:reviewed.toISOString(),maps:[map]}));
}

export const reviewedQualifierIds = stages.flatMap(stage => stage.maps.map(map => map.matchId));

export async function readPlayerQualifiers(db:Db,playerId:string,snapshotAt:string){
  const {rows}=await sql<{account:string}>`
    SELECT external_account_id AS account FROM player_account_evidence WHERE player_id=${playerId}
    UNION SELECT external_account_id FROM player_external_accounts WHERE player_id=${playerId}`.execute(db);
  const evidence=await readAccountEvidence(db,rows.map(row=>row.account));
  const current=evidence.filter(row=>row.fetchedAt<=snapshotAt &&
    (row.eventAt===null||row.eventAt<=snapshotAt) && (row.knownAt===null||row.knownAt<=snapshotAt));
  const accounts=rows.map(row=>row.account).filter(account=>resolveIdentity(current,account,null).playerId===playerId);
  if(!accounts.length)return [];

  const collected=await sql<{stage:string;tournamentId:string;externalLeagueId:string;reviewed:Date;map:QualifierMap}>`
    SELECT s.label AS stage,s.tournament_id AS "tournamentId",s.league_id AS "externalLeagueId",c.verified_at AS reviewed,c.evidence->'map' AS map
    FROM closed_qualifier_candidates c JOIN closed_qualifier_stages s ON s.id=c.stage_id
    WHERE s.enabled AND c.status='verified' AND c.verified_at<=${snapshotAt}
      AND ((c.evidence#>'{map,radiant,accounts}') ?| ${accounts}::text[]
        OR (c.evidence#>'{map,dire,accounts}') ?| ${accounts}::text[])
    ORDER BY c.verified_at DESC,s.tournament_id,c.match_id`.execute(db);
  const observations=[
    ...[...playerStages,...essenceStages,...predatorStages,...fissureStages]
      .flatMap(({maps,...stage})=>maps.map(map=>({...stage,map,verification:'stratz' as const}))),
    ...fissureReplayStages.flatMap(({maps,...stage})=>maps.map(map=>({...stage,map,verification:'valve_replay' as const}))),
    ...collected.rows.map(({reviewed,map,...row})=>({...row,reviewedAt:reviewed.toISOString(),verification:'stratz' as const,
      map:{matchId:map.matchId,startedAt:map.startedAt,endedAt:map.endedAt,
        accounts:[...(map.radiant.accounts??[]),...(map.dire.accounts??[])]}})),
  ].filter(({reviewedAt,map})=>reviewedAt<=snapshotAt && map.endedAt<snapshotAt &&
    map.accounts.filter(account=>accounts.includes(account)).length===1);
  if(!observations.length)return [];
  const excluded=await sql<{id:string}>`SELECT id FROM matches
    WHERE id=ANY(${observations.map(row=>row.map.matchId)}::bigint[])
      AND (is_pro IS TRUE OR ingest_state='conflict')`.execute(db);
  const seen=new Set(excluded.rows.map(row=>row.id));
  const groups=new Map<string,{tournamentId:string;leagueId:string;stage:string;maps:number;firstAt:string;lastAt:string;
    reviewedAt:string;verificationSources:PlayerQualifierVerification[]}>();
  for(const {externalLeagueId,tournamentId,stage,reviewedAt,map,verification} of observations){
    if(seen.has(map.matchId))continue;
    seen.add(map.matchId);
    const key=tournamentId+':'+externalLeagueId;
    const current=groups.get(key)??{tournamentId,leagueId:externalLeagueId,stage,maps:0,
      firstAt:map.startedAt,lastAt:map.startedAt,reviewedAt,verificationSources:[]};
    current.maps++;
    if(!current.verificationSources.includes(verification))current.verificationSources.push(verification);
    if(map.startedAt<current.firstAt)current.firstAt=map.startedAt;
    if(map.startedAt>current.lastAt)current.lastAt=map.startedAt;
    if(reviewedAt>current.reviewedAt)current.reviewedAt=reviewedAt;
    groups.set(key,current);
  }
  return [...groups.values()].sort((a,b)=>b.lastAt.localeCompare(a.lastAt)||a.leagueId.localeCompare(b.leagueId));
}

export function compareQualifierMaps(
  externalTeamId: string | null, leagueFilter: string | null | undefined,
  input: CompareRequest & {fromAt:string; cutoffAt:string}, snapshotAt: string,
  lineup: CompareRequest['lineupA'], identities: ReadonlyMap<string,{playerId:string|null;status:string}>,
  patches: GameRegistry['patches'], excludedIds: ReadonlySet<string>,collected:readonly QualifierStage[]=[],
) {
  if (!externalTeamId) return null;
  const selected = new Set(lineup.map(slot => slot.playerId));
  const resolved = new Set([...identities.values()].map(proof => proof.playerId));
  const complete = selected.size === 5 && [...selected].every(id => id !== null && resolved.has(id));
  const visiblePatches = patches.filter(p => p.fetchedAt <= snapshotAt);
  const seen=new Set<string>();
  return [...stages,...collected].flatMap(stage => {
    if (stage.reviewedAt > snapshotAt || (leagueFilter !== undefined && stage.externalLeagueId !== leagueFilter)) return [];
    return stage.maps.flatMap(map => {
      if (map.startedAt < input.fromAt || map.endedAt >= input.cutoffAt || excludedIds.has(map.matchId)) return [];
      if (input.patchId && resolvePatchAt(visiblePatches,map.startedAt,snapshotAt).value !== input.patchId) return [];
      const radiant = map.radiant.teamId === externalTeamId;
      if (!radiant && map.dire.teamId !== externalTeamId) return [];
      if(seen.has(map.matchId))return [];
      seen.add(map.matchId);
      const accounts = (radiant ? map.radiant : map.dire).accounts;
      const proofs = accounts?.map(account => identities.get(account));
      const players = proofs?.flatMap(proof => proof?.playerId ?? []) ?? [];
      const comparable = complete && accounts?.length === 5 && new Set(accounts).size === 5 &&
        !proofs?.some(proof => proof?.status === 'conflict') && new Set(players).size === players.length;
      return [{matchId:map.matchId,stage:stage.stage,stageUrl:stage.stageUrl,revision:stage.revision,
        source:'OpenDota + STRATZ' as const,fetchedAt:map.fetchedAt,startedAt:map.startedAt,
        won:radiant === map.radiantWon,matchingPlayers:comparable ? players.filter(id => selected.has(id)).length : null}];
    });
  });
}
