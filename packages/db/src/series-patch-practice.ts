import {sql} from 'kysely';
import type {Db} from './index.js';
import {GameRegistryRepository} from './game-context-repository.js';
import {resolvePatchAt} from './game-context.js';
import {readProMapInventory} from './pro-map-reader.js';
import {collectProMaps} from './pro-maps.js';

export async function readSeriesPatchPractice(db:Db, lineups:{teamA:string[];teamB:string[]}, checkedAt:string) {
 const ids=[...lineups.teamA,...lineups.teamB];
 return db.transaction().setIsolationLevel('repeatable read').execute(async trx=>{
  const registry=await new GameRegistryRepository(trx).snapshot();
  const evidence=registry.patches.filter(row=>row.fetchedAt<=checkedAt);
  const horizon=evidence.filter(row=>row.reviewState==='accepted'||row.reviewState==='conflict')
    .map(row=>row.coverageUntil).sort().at(-1);
  const reviewed=(await sql<{match_id:string;patch_label:string;started_at:Date;reviewed_at:Date}>`
    SELECT r.match_id,r.patch_label,m.started_at,r.reviewed_at FROM reviewed_map_patch r
    JOIN matches m ON m.id=r.match_id WHERE r.reviewed_at<=${checkedAt} AND m.is_pro IS TRUE
    AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
    AND m.started_at+make_interval(secs=>m.duration_seconds)<${checkedAt}::timestamptz
    ORDER BY m.started_at DESC,m.id DESC`.execute(trx)).rows;
  const byMap=new Map(reviewed.map(row=>[row.match_id,row.patch_label]));
  const latest=reviewed[0];
  if(!horizon&&!latest)return {status:'unavailable',reason:'PATCH_UNKNOWN'} as const;
  const registryTime=horizon?new Date(Date.parse(horizon)-1).toISOString():undefined;
  const patch=registryTime?resolvePatchAt(evidence,registryTime,checkedAt):null;
  if(patch && !patch.value)return {status:'unavailable',reason:'PATCH_UNKNOWN'} as const;
  const useReplay=!!latest && (!registryTime || latest.started_at.toISOString()>registryTime);
  const observedAt=useReplay?latest!.started_at.toISOString():registryTime!;
  const patchLabels=new Map((await sql<{id:string;label:string}>`SELECT id,label FROM patches`.execute(trx)).rows.map(row=>[row.id,row.label]));
  const registryLabel=patch?.value?patchLabels.get(patch.value):undefined;
  const label=useReplay?latest!.patch_label:registryLabel;
  const release=registryLabel===label?evidence.find(row=>patch?.evidenceIds.includes(row.id) && row.patchId===patch.value)?.releasedAt:undefined;
  const fromAt=release??reviewed.filter(row=>row.patch_label===label).at(-1)?.started_at.toISOString();
  if(!fromAt||!label)return {status:'unavailable',reason:'PATCH_UNKNOWN'} as const;
  const existing=await sql`SELECT id FROM players WHERE id=ANY(${ids}::bigint[])`.execute(trx);
  if(existing.rows.length!==ids.length)return {status:'unavailable',reason:'LINEUP_UNKNOWN'} as const;
  const inventory=await readProMapInventory(trx,sql`m.is_pro IS TRUE AND EXISTS (
    SELECT 1 FROM match_players p WHERE p.match_id=m.id AND (p.player_id=ANY(${ids}::bigint[])
      OR p.source_account_id::text IN (
        SELECT external_account_id FROM player_account_evidence WHERE player_id=ANY(${ids}::bigint[])
        UNION SELECT external_account_id FROM player_external_accounts WHERE player_id=ANY(${ids}::bigint[])
        UNION SELECT opendota_account_id::text FROM players WHERE id=ANY(${ids}::bigint[]))))`,fromAt,checkedAt,checkedAt);
  if(!inventory)return {status:'unavailable',reason:'WINDOW_TOO_LARGE'} as const;
  const candidates=inventory.candidates.filter(map=>map.durationSeconds!==null &&
    Date.parse(map.startedAt)+map.durationSeconds*1000<Date.parse(checkedAt));
  const count=(playerId:string)=>{
   const {eligible}=collectProMaps('players',playerId,{fromAt,cutoffAt:checkedAt,limit:20},
     checkedAt,candidates,inventory.registry,inventory.evidence);
   let knownPatchMaps=0,unknownPatchMaps=0;
   for(const map of eligible){
    const replay=byMap.get(map.matchId);
    const interval=map.patchId===null?undefined:patchLabels.get(map.patchId);
    const conflict=map.warnings.includes('CONFLICT') || (interval!==undefined && replay!==undefined && interval!==replay);
    const verified=conflict?undefined:replay??interval;
    if(verified===undefined)unknownPatchMaps++;
    else if(verified===label)knownPatchMaps++;
   }
   return {playerId,knownPatchMaps,unknownPatchMaps};
  };
  return {status:'ready',checkedAt,fromAt,observedAt,basis:useReplay?'replay':'release',patchLabel:label,teamA:lineups.teamA.map(count),teamB:lineups.teamB.map(count)} as const;
 });
}
