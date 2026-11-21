import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, createDatabase, prepareReleaseHistory, sql } from '../../packages/db/dist/index.js';
import { buildV1Features, V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';
import { sha } from './bo3-gap-source.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { allowedMaps, earlierMaps } from './bo3-uniform-history.mjs';
import { directRehearsalScore } from './series-forecast-postgres.mjs';

const prefix = 'docs/evidence/s3-09-';
const output = prefix + 'essence-history.json';
const sources = {
  prematch: 'c44156ce297aaf6a76fbb9f4f64f07464eba7a286cac8e055571fbfe0955b7a7',
  wallachia: 'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c',
  four: '040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe',
};
const utcUs = t => BigInt(Date.parse(t)) * 1000n +
  BigInt((t.match(/\.(\d+)Z$/)?.[1] ?? '').padEnd(6, '0').slice(3, 6));
const by = (t, limit) => t != null && BigInt(t) <= limit;

// Outcome verification is a separate observation at the inventory cutoff.
export function rawRecordedBy(map, candidate, cutoff) {
  return BigInt(map.startedAtUs) < cutoff && BigInt(map.completedAtUs) < cutoff &&
    by(candidate.syncedAtUs, cutoff) && by(map.fetchedAtUs, cutoff) && map.factClocks.length > 0 &&
    map.factClocks.every(f => by(f.fetchedAtUs, cutoff) && by(f.recordedAtUs, cutoff) &&
      [f.knownAtUs, f.eventAtUs].every(t => t === null || by(t, cutoff)));
}

async function report() {
  const [prematch, wallachia, four] = await Promise.all([
    pinned(prefix + 'essence-prematch.json', sources.prematch),
    pinned(prefix + 'wallachia-bo3-registration.json', sources.wallachia),
    pinned(prefix + 'four-edition-bo3-registration.json', sources.four),
  ]);
  const { local, valve: { node } } = prematch.input;
  const reserved = { editions: new Set([node.leagueId]), maps: new Set(node.mapIds),
    series: new Set(['opendota:' + node.providerSeriesId]) };
  for (const reg of [wallachia, four]) {
    reg.window.editionIds.forEach(id => reserved.editions.add(id));
    for (const row of reg.rows) {
      reserved.series.add('opendota:' + row.seriesId);
      row.mapIds.forEach(id => reserved.maps.add(id));
    }
  }
  const db = createDatabase(process.env.DATABASE_URL);
  let snapshot;
  try {
    const { rows: [row] } = await sql`SELECT snapshot_text FROM v1_runtime_snapshots
      WHERE prediction_id=${local.predictionId}`.execute(db);
    assert.equal(sha(row.snapshot_text), local.snapshotSha256);
    snapshot = JSON.parse(row.snapshot_text);
  } finally { await db.destroy(); }
  const { history, inventory } = prepareReleaseHistory(snapshot.source);
  assert.equal(history.syntheticOnly, false);
  const original = snapshot.features.scenario;
  const selected = utcUs(local.lineupRecordedAt), cutoff = utcUs(snapshot.cutoffAt);
  assert.equal(original.lineup.selectedAtUs, selected.toString());
  assert.equal(original.cutoffAtUs, cutoff.toString());
  assert.equal(history.snapshotAtUs, cutoff.toString());
  assert(selected < cutoff && cutoff <= utcUs(local.issuedAt) && utcUs(local.issuedAt) < utcUs(prematch.result.firstStart));
  const teams = ['A', 'B'].map((side, i) => {
    const team = local.teams[i];
    assert.deepEqual(original['team' + side], team.lineup);
    return { ...team, teamId: snapshot.scenario.input['team' + side + 'Id'] };
  }).sort((a,b) => BigInt(a.teamId) < BigInt(b.teamId) ? -1 : 1);
  assert(BigInt(teams[0].teamId) < BigInt(teams[1].teamId));
  const scenario = { ...original, teamA: teams[0].lineup, teamB: teams[1].lineup };
  const candidates = new Map(inventory.source.candidates.map(m => [m.matchId, m]));
  const scoped = earlierMaps(allowedMaps(history.maps, inventory.metadata, reserved), original.cutoffAtUs);
  const maps = scoped.filter(m => rawRecordedBy(m, candidates.get(m.matchId), selected));
  const availableIds = new Set(maps.map(m => m.matchId));
  const unconfirmedBySelection = scoped.filter(m => !availableIds.has(m.matchId)).map(m => m.matchId);
  const { sourceFingerprint: originalFingerprint, ...body } = { ...history, maps };
  const inputHistory = { ...body, sourceFingerprint: sha(canonicalContextJson(body)) };
  const features = buildV1Features(inputHistory, scenario);
  const direct = directRehearsalScore(features);
  assert.equal(direct.featureSha256, features.fingerprint);
  assert.equal(features.status === 'ready', Number.isFinite(direct.probability));
  const usedIds = new Set(features.history.usedMatchIds);
  const used = maps.filter(m => usedIds.has(m.matchId));
  assert.equal(used.length, usedIds.size);
  // This replay uses one inventory in which all identity evidence predates selection.
  assert(history.identities.every(i => [i.fetchedAt, i.knownAt, i.eventAt].every(t => t === null || utcUs(t) <= selected)));
  assert(used.every(m => BigInt(m.labelVerifiedAtUs) === cutoff));
  const players = teams.flatMap(({ teamId, providerTeamId }, i) => (i ? features.teamB : features.teamA).map(p => {
    const mapIds = used.filter(m => [...m.teamA, ...m.teamB].some(member =>
      member.accountId === p.accountId && member.playerId === p.playerId)).map(m => m.matchId);
    assert.equal(mapIds.length, p.maps);
    return { teamId, providerTeamId, playerId: p.playerId, accountId: p.accountId, maps: p.maps, mapIds };
  }));
  return { format: 'essence-bo3-development-history-v1', candidate: direct.candidateId, sources,
    predictionId: local.predictionId, snapshotSha256: local.snapshotSha256, providerMatchId: local.matchId,
    selectedAt: local.lineupRecordedAt, inventoryCutoffAt: snapshot.cutoffAt, mapIssuedAt: local.issuedAt,
    firstMapStart: prematch.result.firstStart, warmupFrom: inventory.source.request.fromAt,
    originalFingerprint, featureSha256: features.fingerprint, excludedEditionIds: [...reserved.editions],
    unconfirmedBySelection, usedHistoryMaps: used.length, distinctSelectedPlayerMaps: new Set(players.flatMap(p => p.mapIds)).size,
    verificationAtOrBeforeSelectionInThisInventory: used.filter(m => by(m.labelVerifiedAtUs, selected)).length,
    minimum: V1_FEATURE_POLICY.minCompletedProMapsPerPlayer, historyStatusAtInventoryCutoff: features.status,
    reasons: features.reasons, independentSeries: 0, issuedBo3Forecasts: 0, players };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['build','verify'].includes(mode));
  const result = await report(), bytes = JSON.stringify(result, null, 2) + '\n';
  if (mode === 'build') await saveOnce(output, bytes);
  else assert.equal(await readFile(output, 'utf8'), bytes);
  console.log(mode, result.historyStatusAtInventoryCutoff, result.usedHistoryMaps, result.players.map(p => p.maps));
}
