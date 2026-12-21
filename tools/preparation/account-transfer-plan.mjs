import {collect} from '../../apps/api/dist/modules/lineup-sync/snapshot.js';
import {PlayerCatalogueRepository, canonicalContextJson, readAccountEvidence, resolveIdentity, sql} from '../../packages/db/dist/index.js';

// The caller provides separately authenticated source and target connections.
async function snapshot(db, owner, read) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const owners = (await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
    if (owners.length !== 1 || owners[0].id !== owner) throw Error('owner_mismatch');
    return read(tx);
  });
}

async function currentLinks(tx, owner, providers) {
  const {rows} = await sql`SELECT DISTINCT ON (external_player_id) external_player_id::text AS provider_id,
    player_id::text, account_id FROM provider_player_links
    WHERE owner_user_id=${owner}::uuid AND external_player_id=ANY(${providers}::bigint[])
    ORDER BY external_player_id,id DESC`.execute(tx);
  const result = new Map(rows.map(row => [row.provider_id,row]));
  const catalogue = new PlayerCatalogueRepository(tx);
  for (const id of providers.filter(id => !result.has(id))) {
    const {rows: candidates} = await catalogue.link(owner,id);
    if (candidates.length === 1) {
      result.set(id,{player_id:candidates[0].playerId, account_id:candidates[0].accountId});
    }
  }
  return result;
}

export function mapProofs(slot, sourceLink, targetLink, proofs, existing) {
  if ([sourceLink,targetLink].some(link => link?.account_id !== slot.accountId)) return {issue:'account_mapping_changed'};
  if (!proofs.length || resolveIdentity(proofs,slot.accountId,null).playerId !== sourceLink.player_id)
    return {issue:'source_identity_unresolved'};
  if (proofs.some(p => p.playerId !== sourceLink.player_id || p.status !== 'verified' || !p.observationId.startsWith('proof:')))
    return {issue:'source_requires_review'};
  if (existing.some(p => p.playerId !== targetLink.player_id || p.status !== 'verified'))
    return {issue:'target_requires_review'};
  const evidence = proofs.map(({observationId,...row}) => ({
    sourceObservationId:observationId, sourcePlayerId:row.playerId, ...row, playerId:targetLink.player_id
  }));
  return {evidence};
}

export async function planAccountTransfer(local, remote, owner) {
  const source = await snapshot(local,owner,async tx => {
    const items = (await collect(tx)).filter(item => item.lineup);
    const slots = items.flatMap(item => item.lineup.players);
    const accounts = [...new Set(slots.map(p => p.accountId))];
    const providers = [...new Set(slots.map(p => p.providerPlayerId))];
    return {items,slots,accounts,providers,links:await currentLinks(tx,owner,providers),
      proofs:await readAccountEvidence(tx,accounts)};
  });
  return snapshot(remote,owner,async tx => {
    const links = await currentLinks(tx,owner,source.providers);
    const existing = await readAccountEvidence(tx,source.accounts);
    const receipts = (await sql`SELECT to_regclass('public.account_evidence_local_receipts') IS NOT NULL
      AND to_regprocedure('public.observe_local_account_evidence()') IS NOT NULL AS installed`.execute(tx)).rows[0].installed;
    const evidence = new Map(), issues = [];
    for (const slot of source.slots) {
      const result = mapProofs(slot,source.links.get(slot.providerPlayerId),links.get(slot.providerPlayerId),
        source.proofs.filter(p => p.externalAccountId === slot.accountId),existing.filter(p => p.externalAccountId === slot.accountId));
      if (result.issue) { issues.push({...slot,reason:result.issue}); continue; }
      for (const row of result.evidence) {
        const previous = evidence.get(row.sourceObservationId);
        if (previous && canonicalContextJson(previous) !== canonicalContextJson(row)) throw Error('inconsistent_target_mapping');
        evidence.set(row.sourceObservationId,row);
      }
    }
    return {format:'preparation-account-transfer-plan-v1',dryRun:true,owner,receiptSchemaPresent:receipts,
      lineupCount:source.items.length,accountCount:source.accounts.length,issues,
      evidence:[...evidence.values()].sort((a,b)=>a.sourceObservationId.localeCompare(b.sourceObservationId))};
  });
}
