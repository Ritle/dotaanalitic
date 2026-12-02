import type {CompareRequest, GameRegistry} from '@dota/contracts';
import stages from './reviewed-qualifiers.json' with {type:'json'};
import {resolvePatchAt} from './game-context.js';

export const reviewedQualifierIds = stages.flatMap(stage => stage.maps.map(map => map.matchId));

export function compareQualifierMaps(
  externalTeamId: string | null, leagueFilter: string | null | undefined,
  input: CompareRequest & {fromAt:string; cutoffAt:string}, snapshotAt: string,
  lineup: CompareRequest['lineupA'], identities: ReadonlyMap<string,{playerId:string|null;status:string}>,
  patches: GameRegistry['patches'], excludedIds: ReadonlySet<string>,
) {
  if (!externalTeamId) return null;
  const selected = new Set(lineup.map(slot => slot.playerId));
  const resolved = new Set([...identities.values()].map(proof => proof.playerId));
  const complete = selected.size === 5 && [...selected].every(id => id !== null && resolved.has(id));
  const visiblePatches = patches.filter(p => p.fetchedAt <= snapshotAt);
  return stages.flatMap(stage => {
    if (stage.reviewedAt > snapshotAt || (leagueFilter !== undefined && stage.externalLeagueId !== leagueFilter)) return [];
    return stage.maps.flatMap(map => {
      if (map.startedAt < input.fromAt || map.endedAt >= input.cutoffAt || excludedIds.has(map.matchId)) return [];
      if (input.patchId && resolvePatchAt(visiblePatches,map.startedAt,snapshotAt).value !== input.patchId) return [];
      const radiant = map.radiant.teamId === externalTeamId;
      if (!radiant && map.dire.teamId !== externalTeamId) return [];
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
