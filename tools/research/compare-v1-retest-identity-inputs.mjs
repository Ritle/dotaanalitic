// Read-only comparison on a migrated restore of the November V1 registry backup.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase, sql } from '../../packages/db/dist/index.js';
import { readAccountEvidence } from '../../packages/db/dist/identity-repository.js';
import { resolveIdentity } from '../../packages/db/dist/identity.js';
import { prepareV1Data } from '../../packages/db/dist/v1-data.js';
import { prepareV1PerMapFeatureHistory } from '../../packages/db/dist/v1-features.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { reconcileRetestImport } from '../../scripts/lib/v1-retest-import.mjs';

const bundle = process.argv[2];
if (!bundle || !process.env.DATABASE_URL) throw Error('Expected archived bundle directory and restored DATABASE_URL');
const checkpoint = JSON.parse(await readFile(new URL('../../docs/evidence/s3-03-v1-retest-evaluation.json', import.meta.url)));
const digest = data => createHash('sha256').update(data).digest('hex');
async function checkedJson(path, sha256) {
  const bytes = await readFile(join(bundle, path));
  assert.equal(digest(bytes), sha256, path);
  return JSON.parse(bytes);
}
const capsule = await checkedJson('frozen/input.json', checkpoint.firstScoring.capsuleSha256);
const report = await checkedJson('evaluation/report.json', checkpoint.reportSha256);
const archived = JSON.parse(capsule.dataset.text);
const plan = JSON.parse(capsule.importPlan.text);
const { source } = archived;
const { snapshotAt } = source.request;
const accounts = [...new Set(source.candidates.flatMap(m => m.players.flatMap(p => p.sourceAccountId ?? [])))];
const db = createDatabase(process.env.DATABASE_URL);
let observations;
try {
  observations = await db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    // The archived repository selected all observations and then applied fetchedAt <= snapshotAt.
    const old = (await readAccountEvidence(tx, accounts)).filter(r => r.fetchedAt <= snapshotAt);
    const current = await readAccountEvidence(tx, accounts, snapshotAt);
    const receipts = (await sql`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE observed_at <= ${snapshotAt}::timestamptz)::int AS at_cutoff
      FROM account_evidence_local_receipts WHERE database_key = account_evidence_database_key()`.execute(tx)).rows[0];
    return { old, current, receipts };
  });
} finally { await db.destroy(); }

function ordered(rows) {
  return [...rows].sort((a, b) => a.observationId.localeCompare(b.observationId));
}
assert.ok(isDeepStrictEqual(ordered(observations.old), ordered(source.identities)), 'archived evidence must replay exactly');
const currentDataset = prepareV1Data({ ...source, identities: observations.current });
const coverage = reconcileRetestImport(plan, currentDataset);
const currentReady = new Set(coverage.rows.filter(r => r.ready && !r.exposureExcluded).map(r => r.matchId));
assert.deepEqual(new Set(report.rows.map(r => r.matchId)), new Set(report.features.map(r => r.matchId)));
assert.equal(report.features.length, 664);
assert.equal(new Set(report.features.map(r => r.matchId)).size, 664);
const archivedTargets = new Set(capsule.coverage.rows.filter(r => r.ready && !r.exposureExcluded).map(r => r.matchId));
assert.deepEqual(new Set(report.features.map(r => r.matchId)), archivedTargets);
const originalHistory = prepareV1PerMapFeatureHistory(source);
const currentHistory = prepareV1PerMapFeatureHistory(currentDataset.source);
const originalBuild = createV1FeatureBuilder(originalHistory);
const currentBuild = createV1FeatureBuilder(currentHistory);
const maps = new Map(currentHistory.maps.map(m => [m.matchId, m]));
const currentIds = new Set(observations.current.map(r => r.observationId));
const removed = observations.old.filter(r => !currentIds.has(r.observationId));
const retained = observations.old.filter(r => currentIds.has(r.observationId));
assert.ok(isDeepStrictEqual(ordered(retained), ordered(observations.current)), 'new reader must only filter evidence on this restore');
const removedAccounts = new Set(removed.map(r => r.externalAccountId));
const changedPlayers = new Set();
for (const id of removedAccounts) {
  const resolve = rows => resolveIdentity(rows.filter(r => r.externalAccountId === id &&
    (r.knownAt === null || r.knownAt <= snapshotAt) && (r.eventAt === null || r.eventAt <= snapshotAt)), id, null).playerId;
  if (resolve(observations.old) !== resolve(observations.current)) changedPlayers.add(id);
}

const targets = { evidenceChanged: 0, lineupChangedOrUnresolved: 0, mapInHistory: 0,
  incompleteSeriesOrMissingCoverage: 0, featureReady: 0, sameNumericFeatures: 0, changedNumericFeatures: 0,
  samePriorMapIdsAmongReady: 0 };
for (const { matchId, result } of report.features) {
  assert.ok(isDeepStrictEqual(originalBuild(result.scenario), result), 'archived feature replay ' + matchId);
  const members = [...result.scenario.teamA, ...result.scenario.teamB];
  if (members.some(m => removedAccounts.has(m.accountId))) targets.evidenceChanged++;
  if (members.some(m => changedPlayers.has(m.accountId))) targets.lineupChangedOrUnresolved++;
  if (!currentReady.has(matchId)) targets.incompleteSeriesOrMissingCoverage++;
  const map = maps.get(matchId);
  if (!map) continue;
  targets.mapInHistory++;
  const raw = source.candidates.find(m => m.matchId === matchId);
  const radiantFirst = BigInt(raw.radiantTeamId) < BigInt(raw.direTeamId);
  const current = currentBuild({ ...result.scenario, teamA: radiantFirst ? map.teamA : map.teamB,
    teamB: radiantFirst ? map.teamB : map.teamA, lineup: { ...result.scenario.lineup, revision: currentDataset.fingerprint } });
  if (current.status !== 'ready') continue;
  targets.featureReady++;
  if (isDeepStrictEqual(result.features, current.features)) targets.sameNumericFeatures++;
  else targets.changedNumericFeatures++;
  if (isDeepStrictEqual(result.history.usedMatchIds, current.history.usedMatchIds)) targets.samePriorMapIdsAmongReady++;
}
const types = rows => ({ proof: rows.filter(r => r.observationId.startsWith('proof:')).length,
  legacy: rows.filter(r => r.observationId.startsWith('legacy:')).length });
console.log(JSON.stringify({ snapshotAt, archivedReportSha256: checkpoint.reportSha256,
  previousEvidence: types(observations.old), currentEvidence: types(observations.current),
  removedAccounts: removedAccounts.size, changedPlayers: changedPlayers.size, receipts: observations.receipts,
  historyMaps: { archived: originalHistory.maps.length, current: maps.size },
  seriesCoverage: { archived: capsule.coverage.summary, current: coverage.summary }, targets }, null, 2));
