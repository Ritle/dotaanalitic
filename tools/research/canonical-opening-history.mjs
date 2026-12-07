import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase, resolveIdentity} from '../../packages/db/dist/index.js';
import {readAccountEvidence} from '../../packages/db/dist/identity-repository.js';
import {frozenExposures} from './bo3-independent-capacity.mjs';
import {reports} from './opening-history-reports.mjs';
import {pinned, sha} from './research-inputs.mjs';
import {arlington, capture, dubai, epic, groupQuery, malaysia, riyadh, screenGroups, seedQuery,
  singapore, stockholm, ti2022} from './tournament-opening-history.mjs';

// Use current verified identities for retrospective participation. Retain the observed
// Steam32 per slot and apply the historical cutoff to the entire source series.
export function screenCanonicalMeeting(meeting, groups, owners, byPlayer) {
  const members = meeting.members.map(({account}) => {
    const playerId = owners.get(account);
    if (!playerId) return {account, playerId:null, maps:0};
    const sources = byPlayer.get(playerId);
    const byAccount = new Map(sources.map(id => [id, new Set()]));
    const ambiguousMaps = [];
    for (const group of groups) {
      if (group.completedAt >= meeting.start) continue;
      for (const map of group.maps) {
        const slots = map.slots.filter(p => byAccount.has(p.account_id));
        if (slots.length === 1) byAccount.get(slots[0].account_id).add(map.match_id);
        if (slots.length > 1) ambiguousMaps.push(map.match_id);
      }
    }
    const mapsByAccount = Object.fromEntries([...byAccount].map(([id, ids]) => [id, [...ids]]));
    const maps = new Set(Object.values(mapsByAccount).flat()).size;
    return {account, playerId, maps, ...(sources.length > 1 ? {
      mapsByAccount, ambiguousMaps
    } : {})};
  });
  const players = new Set(members.map(p => p.playerId));
  const qualified = members.length === 10 && players.size === 10 && !players.has(null) &&
    members.every(p => p.maps >= 5);
  return {meetingId:meeting.meetingId, seriesId:meeting.seriesId, qualified, members};
}

async function snapshotRegistry() {
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
      const {revision} = await tx.selectFrom('identity_registry_state').select('revision').executeTakeFirstOrThrow();
      const ids = await tx.selectFrom('player_account_evidence').select('external_account_id')
        .union(tx.selectFrom('player_external_accounts').select('external_account_id')
          .where('provider', 'in', ['stratz', 'opendota'])).execute();
      const evidence = await readAccountEvidence(tx, ids.map(r => r.external_account_id));
      return {revision, evidence:evidence.sort((a,b) => a.observationId.localeCompare(b.observationId))};
    });
  } finally { await db.destroy(); }
}

export function verifiedLinks({revision, evidence}) {
  const owners = new Map(), proofs = new Map();
  for (const [account, rows] of Map.groupBy(evidence, r => r.externalAccountId)) {
    const proof = resolveIdentity(rows, account, null);
    if (proof.status === 'verified') {
      owners.set(account, proof.playerId);
      proofs.set(account, proof.observationIds);
    }
  }
  const byPlayer = Map.groupBy([...owners.keys()].sort(), account => owners.get(account));
  return {revision, owners, byPlayer, proofs};
}

// The original bounded search used the first appearance of each opening Steam32.
// Search its other verified accounts at the player's earliest opening as well.
export function additionalSearches(meetings, owners, byPlayer) {
  const first = new Map();
  for (const m of meetings.toSorted((a,b) => a.start-b.start)) {
    for (const {account} of m.members) if (!first.has(account)) first.set(account, m);
  }
  const extra = new Map();
  for (const [account, m] of first) {
    for (const id of byPlayer.get(owners.get(account)) ?? []) {
      if ((!first.has(id) || first.get(id).start > m.start) &&
          (!extra.has(id) || extra.get(id).start > m.start)) extra.set(id, m);
    }
  }
  return [...extra].sort(([a],[b]) => a.localeCompare(b));
}

export async function loadEditionHistory(name, scope, digest, links, excluded, online = false) {
  const report = await pinned('.tools/s309-'+name+'-opening-history-r1.json', digest);
  assert.deepEqual(report.pendingHistorySeries, []);
  const dir = '.tools/'+name+'-history-r1';
  const maps = [];
  for (const [i, ref] of report.groups.entries()) {
    const page = JSON.parse(await readFile(dir+'/group-'+(i*25)+'.json'));
    assert.equal(sha(page.body), ref.bodySha256);
    maps.push(...JSON.parse(page.body).rows);
  }
  const baseSeries = new Set(maps.map(m => m.series_id));
  const seeds = [], receipts = [];
  const extra = additionalSearches(report.meetings, links.owners, links.byPlayer);
  async function rowsFor(query) {
    const page = await capture(dir, 'canonical-'+sha(query), query, online);
    receipts.push({querySha256:sha(query), bodySha256:page.sha256, fetchedAt:page.fetchedAt});
    return JSON.parse(page.body).rows;
  }
  for (const [account, target] of extra) {
    const rows = await rowsFor(seedQuery([[account,target]],scope.omittedLeagues));
    assert(rows.length <= 25 && new Set(rows.map(r => r.map)).size === rows.length);
    for (const row of rows) {
      assert(row.account === account && BigInt(row.map) < BigInt(target.mapId));
      seeds.push({...row, cutoff:target.start});
    }
  }
  const ids = [...new Set(seeds.map(r => r.series))].filter(id => !baseSeries.has(id)).sort();
  for (let i=0; i<ids.length; i+=25) {
    const batch = ids.slice(i,i+25), rows = await rowsFor(groupQuery(batch));
    assert.deepEqual(new Set(rows.map(r => r.series_id)), new Set(batch));
    assert(rows.every(r => r.total === rows.length));
    maps.push(...rows);
  }
  const byId = new Map(maps.map(m => [m.match_id,m]));
  assert.equal(byId.size, maps.length, 'duplicate history map');
  for (const r of seeds) {
    const map = byId.get(r.map);
    assert(map?.series_id === r.series && map.slots?.some(p => p.account_id === r.account) &&
      map.start_time+map.duration < r.cutoff, 'alternate-account seed mismatch');
  }
  const screened = screenGroups(maps, scope, excluded, links.owners);
  const groups = screened.accepted.map(g => ({completedAt:g.completedAt, maps:screened.grouped.get(g.series)}));
  return {report, groups, extra, receipts};
}

async function edition(name, scope, digest, links, excluded, online) {
  const {report, groups, extra, receipts} = await loadEditionHistory(name, scope, digest, links, excluded, online);
  const meetings = report.meetings.map(m => screenCanonicalMeeting(m, groups, links.owners, links.byPlayer));
  return {name, archiveSha256:digest, additionalSearchAccounts:extra.map(([a]) => a), receipts,
    screened:meetings.length, qualified:meetings.filter(m => m.qualified).length,
    qualifiedMeetingIds:meetings.filter(m => m.qualified).map(m => m.meetingId),
    excluded:meetings.filter(m => !m.qualified).map(m => ({meetingId:m.meetingId,
      shortHistory:m.members.filter(p => p.maps<5), players:m.members.map(p => p.playerId)})),
    combinedAccounts:meetings.flatMap(m => m.members.filter(p => p.mapsByAccount).map(p => ({
      meetingId:m.meetingId, ...p, observationIds:Object.fromEntries(
        Object.keys(p.mapsByAccount).map(id => [id,links.proofs.get(id)]))
    })))};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, snapshot, output, ...rest] = process.argv.slice(2);
  if (action === 'snapshot') {
    assert(snapshot && !output && !rest.length, 'Expected new registry snapshot path');
    await writeFile(snapshot, JSON.stringify(await snapshotRegistry())+'\n', {flag:'wx'});
  } else {
    assert(['collect','replay'].includes(action) && snapshot && output && !rest.length,
      'Expected collect|replay, registry snapshot and new output path');
    await run(action,snapshot,output);
  }
}

async function run(action,snapshot,output) {
  const bytes = await readFile(snapshot);
  const links = verifiedLinks(JSON.parse(bytes));
  const frozen = await frozenExposures();
  const unionSha = sha(JSON.stringify(Object.fromEntries(Object.entries(frozen).map(([k,v]) => [k,[...v].sort()]))));
  const panel = await pinned('.tools/s309-bo3-independent-capacity-20261207-r1.json',
    '7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110');
  assert.equal(unionSha, panel.unionInventorySha256);
  const excluded = {maps:frozen.mapIds, series:frozen.openDotaSeriesIds};
  const scopes = [epic,singapore,stockholm,ti2022,arlington,dubai,malaysia,riyadh];
  const editions = [];
  for (const [id,name,digest] of reports) {
    editions.push(await edition(name, scopes.find(s => s.league === id), digest, links, excluded, action === 'collect'));
  }
  const screened = editions.reduce((n,e) => n+e.screened, 0), qualified = editions.reduce((n,e) => n+e.qualified, 0);
  assert.equal(screened, panel.historicalTotals.metadataCandidates);
  const result = {format:'bo3-canonical-opening-history-v1', registryRevision:links.revision,
    registrySha256:sha(bytes), unionSha,
    screened, qualified, editions, independentEvaluationPerformed:false};
  await writeFile(output, JSON.stringify(result,null,2)+'\n', {flag:'wx'});
  console.log({screened, qualified});
}
