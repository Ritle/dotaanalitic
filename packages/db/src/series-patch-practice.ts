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
  if(!horizon)return {status:'unavailable',reason:'PATCH_UNKNOWN'} as const;
  const observedAt=new Date(Date.parse(horizon)-1).toISOString();
  const patch=resolvePatchAt(evidence,observedAt,checkedAt);
  if(patch.value===null)return {status:'unavailable',reason:'PATCH_UNKNOWN'} as const;
  const fromAt=evidence.find(row=>patch.evidenceIds.includes(row.id) && row.patchId===patch.value)?.releasedAt;
  const label=(await sql<{label:string}>`SELECT label FROM patches WHERE id=${patch.value}::bigint`.execute(trx)).rows[0]?.label;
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
   return {playerId,knownPatchMaps:eligible.filter(map=>map.patchId===patch.value).length,
     unknownPatchMaps:eligible.filter(map=>map.patchId===null).length};
  };
  return {status:'ready',checkedAt,fromAt,observedAt,patchLabel:label,teamA:lineups.teamA.map(count),teamB:lineups.teamB.map(count)} as const;
 });
}
