import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from './exposure-ledger-core.mjs';

const read = async path => JSON.parse(await readFile(path));
const path = 'docs/evidence/s3-09-dl30-history-import.json';
const report = await read(path);
const baseline = await read(report.baseline.path);
assert.equal(sha(await readFile(report.baseline.path)), report.baseline.sha256);
const screened = baseline.earlierMapScreen.list.map(m => m.matchId);
const mapped = report.groups.flatMap(g => g.mapIds);
assert.equal(new Set(mapped).size, mapped.length);
assert(screened.every(id => mapped.includes(id)));
assert.deepEqual(mapped.filter(id => !screened.includes(id)).sort(), [...report.additionalMapIds].sort());

const reserved = new Set(), reservedSeries = new Set(), reservedMaps = new Set();
for (const filename of ['wallachia-bo3-registration', 'four-edition-bo3-registration']) {
  const registration = await read('docs/evidence/s3-09-' + filename + '.json');
  registration.window.editionIds.forEach(id => reserved.add(id));
  for (const row of registration.rows) {
    reservedSeries.add(row.seriesId);
    row.mapIds.forEach(id => reservedMaps.add(id));
  }
}
const imported = report.groups.filter(g => g.imported);
for (const g of imported) {
  assert(['professional', 'premium'].includes(g.tier));
  assert.equal(g.seriesType, 1);
  assert([2, 3].includes(g.mapIds.length));
  assert(!reserved.has(g.leagueId) && !reservedSeries.has(g.seriesId));
  assert(g.mapIds.every(id => !reservedMaps.has(id)));
  assert.deepEqual(g.eligibleMapIds, g.mapIds);
  assert.deepEqual(g.details.map(d => d.matchId), g.mapIds);
  assert(g.details.every(d => /^[a-f0-9]{64}$/.test(d.sha256)));
}
const ids = imported.flatMap(g => g.mapIds);
assert.equal(report.after.maps - report.before.maps, ids.length);
assert.equal(report.after.slots - report.before.slots, ids.length * 10);
assert.equal(report.after.artifacts, report.before.artifacts);
assert.equal(report.after.predictions, report.before.predictions);
const short = baseline.teams.flatMap(t => t.players).filter(p => p.reason === 'INSUFFICIENT_PLAYER_HISTORY');
assert.deepEqual(short.map(p => p.accountId).sort(), report.coverage.map(p => p.accountId).sort());
for (const row of report.coverage) {
  assert.equal(row.before, short.find(p => p.accountId === row.accountId).maps);
  assert.equal(row.ready, row.identityReason === null && row.after >= baseline.minMaps);
}
const plan = await read('tools/research/bo3-direct-esl-registration-plan-r7.json');
const previousPlan = await read('tools/research/bo3-direct-esl-registration-plan-r6.json');
assert.deepEqual(plan.editions, previousPlan.editions);
assert.deepEqual(plan.candidateRecipe, previousPlan.candidateRecipe);
const ref = plan.exposure.inventory, priorRef = previousPlan.exposure.inventory;
assert.equal(ref.sha256, sha(await readFile(ref.path)));
const ledger = await read(ref.path), prior = await read(priorRef.path);
assert.equal(ledger.sources[path], sha(await readFile(path)));
assert.equal(ledger.sources[priorRef.path], sha(await readFile(priorRef.path)));
assert.equal(ledger.registrationAllowed, false);
const series = report.groups.map(g => JSON.stringify(['opendota', g.seriesId]));
assert.deepEqual(ledger.mapIds, [...new Set([...prior.mapIds, ...mapped])].sort());
assert.deepEqual(ledger.seriesKeys, [...new Set([...prior.seriesKeys, ...series])].sort());
console.log(`Verified ${screened.length} screened maps, ${ids.length} imported maps and ${report.coverage.length} coverage comparisons.`);

if (process.argv.includes('--database')) {
  const {createDatabase, V1DataRepository, prepareReleaseHistory, canonicalContextJson} = await import('../../packages/db/dist/index.js');
  const {createV1FeatureBuilder} = await import('../../packages/prediction/dist/v1-features.js');
  const {allowedMaps, earlierMaps} = await import('./bo3-uniform-history.mjs');
  const {rawRecordedBy} = await import('./bo3-essence-history.mjs');
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const cutoff = report.checkedAt;
    const micros = date => String(BigInt(Date.parse(date)) * 1000n);
    const artifact = {path, sha256: sha(await readFile(path))};
    const snapshot = await new V1DataRepository(db).exportReleaseInventory({
      fromAt: baseline.historyFrom, toAt: cutoff, snapshotAt: cutoff, maxMaps: 5000
    }, [artifact]);
    const {inventory, history} = prepareReleaseHistory(snapshot);
    const candidates = new Map(inventory.source.candidates.map(c => [c.matchId, c]));
    const heldOut = {maps: reservedMaps, series: new Set([...reservedSeries].map(s => 'opendota:' + s)), editions: reserved};
    const maps = earlierMaps(allowedMaps(history.maps, inventory.metadata, heldOut), micros(cutoff))
      .filter(m => rawRecordedBy(m, candidates.get(m.matchId), BigInt(micros(cutoff))));
    const {sourceFingerprint: previous, ...body} = {...history, maps};
    const sourceFingerprint = sha(canonicalContextJson(body));
    assert.equal(sourceFingerprint, report.featureHistory);
    const build = createV1FeatureBuilder({...body, sourceFingerprint});
    const reviewed = baseline.teams.flatMap(t => t.players);
    for (const row of report.coverage) {
      const control = reviewed.filter(p => p.reason === null && p.accountId !== row.accountId).slice(0, 9);
      const slots = [{playerId: row.playerId, accountId: row.accountId},
        ...control.map(p => ({playerId: p.localPlayerId, accountId: p.accountId}))];
      assert.equal(new Set(slots.map(p => p.accountId)).size, 10);
      const result = build({schemaVersion: 1, cutoffAtUs: micros(cutoff), targetMatchId: null,
        teamA: slots.slice(0, 5), teamB: slots.slice(5),
        lineup: {basis: 'expected', source: 'historical roster input review', selectedAtUs: micros(baseline.asOf), revision: 'dl30-coverage'}});
      const player = result.teamA.find(p => p.accountId === row.accountId);
      assert.equal(player.reason, row.identityReason);
      assert.equal(player.maps, row.after);
    }
    console.log('Reproduced all six history counts at the recorded cutoff.');
  } finally {
    await db.destroy();
  }
}
