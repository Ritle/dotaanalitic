import {readFile} from 'node:fs/promises';
import {PlayerCatalogueRepository, resolveIdentity, sql} from '../../packages/db/dist/index.js';
import {readAccountEvidence} from '../../packages/db/dist/identity-repository.js';
import {canonicalSides, score} from './bo3-canonical-elo-development.mjs';
import {candidateId} from './bo3-player-history-contract.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {decodeHistory, feedHistoryRevision, readPinnedHistory} from './dl30-shared-history.mjs';

export async function loadMonitorHistory(env) {
  const frame = env.BO3_MONITOR_HISTORY_FILE
    ? decodeHistory(await readFile(env.BO3_MONITOR_HISTORY_FILE),feedHistoryRevision)
    : await readPinnedHistory(env.RESEARCH_DATABASE_URL,feedHistoryRevision);
  const {owners} = verifiedLinks({evidence:frame.history.identities,revision:frame.history.identityRevision});
  const frozen = BigInt(Date.parse(frame.frozenAt)) * 1000n;
  const blocked = new Set(frame.history.maps.filter(m => !m.seriesKey || !m.isPro ||
    [m.completedAtUs,m.labelVerifiedAtUs,m.fetchedAtUs].some(t => BigInt(t) >= frozen)).map(m => m.seriesKey));
  const history = frame.history.maps.filter(m => !blocked.has(m.seriesKey)).flatMap(m => {
    const sides = canonicalSides(m,owners);
    return sides ? [{...m,...sides}] : [];
  });
  return {owners,history,frozenAt:frame.frozenAt,digest:feedHistoryRevision.artifactSha256,
    identities:frame.history.identities};
}

// Shared by the application monitor and the independent VPS schedule reader.
// The caller owns the source observation, capture clock and immutable destination.
export async function prepareBo3(tx,match,source,obs,getHistory,registryEvidence=[],supplement) {
  const id = match.providerMatchId;
  const teamIds = match.opponents.map(t => t.providerTeamId);
  const {rows:bindings} = await sql`SELECT DISTINCT ON (b.provider_team_id) b.provider_team_id::text AS team,
      b.id::text, b.owner_user_id, b.binding, b.recorded_at
    FROM expected_roster_catalogue_bindings b JOIN app_users u ON u.id=b.owner_user_id
    WHERE u.is_active AND u.account_role='owner' AND b.provider_team_id=ANY(${teamIds}::bigint[])
    ORDER BY b.provider_team_id,b.revision DESC`.execute(tx);
  if(supplement && bindings.length<2)bindings.push(...await supplement(teamIds,bindings));
  const sides = teamIds.map(team => bindings.find(b => b.team === team));
  if (sides.some(b => !b?.binding.usable || b.binding.players?.length !== 5 ||
      b.recorded_at >= obs.fetched || b.binding.players.some(p => p.identityStatus !== 'verified'))) return 'awaiting_verified_lineups';
  const players = sides.flatMap(b => b.binding.players);
  const accounts = players.map(p => p.accountId);
  if (new Set(accounts).size !== 10 || new Set(players.map(p => p.playerId)).size !== 10) return 'unverified_identity';
  const evidence = await readAccountEvidence(tx,accounts);
  // The VPS replica has roster bindings but no replicated identity evidence.
  // Cross-check the signed-off history with live catalogue links and all local conflicts.
  if(registryEvidence.length) {
    const {rows}=await sql`SELECT id::text,opendota_account_id::text AS account FROM players
      WHERE opendota_account_id=ANY(${accounts}::bigint[]) AND created_at<${obs.fetched}`.execute(tx);
    if(players.some(p=>!rows.some(r=>r.id===p.playerId && r.account===p.accountId)))return 'unverified_identity';
    for (const proof of registryEvidence) if(accounts.includes(proof.externalAccountId))
      evidence.push({...proof,observationId:'history:'+proof.observationId});
  }
  const observedEvidence = evidence.filter(row => Date.parse(row.fetchedAt) <= obs.fetched.getTime());
  const catalogue = new PlayerCatalogueRepository(tx);
  const identityProofs = [];
  for (const player of players) {
    const proof = resolveIdentity(observedEvidence,player.accountId,null);
    const link = await catalogue.link(sides[0].owner_user_id,player.providerPlayerId);
    if (proof.status !== 'verified' || proof.playerId !== player.playerId ||
        resolveIdentity(evidence,player.accountId,null).playerId !== player.playerId || link.rows.length !== 1 ||
        link.rows[0].playerId !== player.playerId || link.rows[0].accountId !== player.accountId) return 'unverified_identity';
    identityProofs.push({accountId:player.accountId,observations:proof.observationIds,link:link.rows[0].decisionId});
  }
  const frame = await getHistory();
  if (!(Date.parse(frame.frozenAt) < obs.fetched.getTime())) return 'history_after_cutoff';
  if (players.some(p => frame.owners.get(p.accountId) !== p.playerId)) return 'unverified_identity';
  const cutoffAtUs = String(BigInt(obs.fetched.getTime()) * 1000n);
  const result = score(frame.history,{mapIds:[],seriesKey:'pandascore:'+id,cutoffAtUs,
    teamA:sides[0].binding.players,teamB:sides[1].binding.players});
  if (result.candidate === null) return 'insufficient_history';
  const rosterEvidence=sides.flatMap(b=>b.roster?[b.roster]:[]);
  return {model:candidateId,providerMatchId:id,...(rosterEvidence.length?{rosterEvidence}:{}),
    edition:obs.edition,stage:obs.stage,teamIds,scheduledAt:match.scheduledAt,cutoffAtUs,
    historySha256:frame.digest,readinessId:obs.id,scheduleSource:source,bindingIds:sides.map(b => b.id),
    identityProofs,teamA:result.teamA,teamB:result.teamB,candidate:result.candidate,direct:result.direct};
}
