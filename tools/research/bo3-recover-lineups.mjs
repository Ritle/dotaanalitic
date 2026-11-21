import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { IdentityProvisioner, prepareReleaseHistory, V1DataRepository } from '../../packages/db/dist/index.js';
import { IngestionService } from '../../packages/ingestion/dist/index.js';
import { historySignature } from './bo3-gap-import.mjs';
import { context, evaluate } from './bo3-freshness-coverage.mjs';
import { freshnessDetails, prefix } from './bo3-freshness-details.mjs';
import { pinned, queueDetails, saveOnce } from './bo3-history-queue-details.mjs';
import { identityLookup } from './bo3-history-queue.mjs';
import { ingest, isolated, state } from './bo3-recovery-copy.mjs';
import { cached, sha } from './wallachia-prior-replay-inputs.mjs';
import { loadProfile } from './wallachia-profile-history.mjs';

const coverageHash = 'e74f7a0ea573dd74d3dd319232a8398d6a460feb9bb7ad15b0b18c870db2326e';
const receiptFile = prefix + 'lineup-recovery-import.json';
const coverageFile = prefix + 'lineup-recovery-coverage.json';
const codePath = 'tools/research/bo3-recover-lineups.mjs';
const loadCoverage = () => pinned(prefix + 'freshness-coverage.json', coverageHash);

async function inputs(coverage, base) {
  const targets = new Set(), mapIds = new Set();
  for (const row of coverage.rows) for (const p of row.blockers ?? []) {
    if (!p.current.playerId) targets.add(p.accountId);
    for (const id of p.archive.eligibleMapIds) mapIds.add(id);
  }
  const sourceMaps = new Map(), claims = new Map();
  for (const ref of coverage.archives) {
    const { history } = prepareReleaseHistory(await pinned(ref.path, ref.sha256));
    for (const map of history.maps.filter(m => mapIds.has(m.matchId))) {
      const previous = sourceMaps.get(map.matchId);
      if (previous) assert.equal(map.payloadSha256, previous.payloadSha256);
      sourceMaps.set(map.matchId, map);
    }
    for (const c of history.identities.filter(c => c.status === 'verified')) {
      const refs = claims.get(c.externalAccountId) ?? new Set();
      refs.add(c.evidenceRef);
      claims.set(c.externalAccountId, refs);
    }
  }
  const known = identityLookup(base.history.identities, base.inventory.source.request.snapshotAt);
  const accounts = new Set(), observations = new Map(), metadata = new Map();
  for (const id of [...mapIds].sort()) {
    const expected = sourceMaps.get(id), obs = await cached(id);
    assert.equal(obs.source.payloadSha256, expected.payloadSha256);
    const series = 'opendota:' + obs.data.series_id;
    assert.equal(series, expected.seriesKey);
    for (const p of [...expected.teamA, ...expected.teamB]) if (!known.has(p.accountId)) accounts.add(p.accountId);
    observations.set(id, obs);
    metadata.set(id, { series_id: String(obs.data.series_id) });
  }
  const profiles = [];
  for (const id of [...accounts].sort()) {
    const { ref, review } = await loadProfile(id);
    assert(review);
    profiles.push({ ref, review, target: targets.has(id), evidence: claims.get(id) });
  }
  assert.deepEqual(new Set(profiles.filter(p => p.target).map(p => p.ref.id)), targets);
  return { profiles, observations, metadata, sourceMaps };
}

async function recordImport() {
  const coverage = await loadCoverage(), old = await pinned(prefix + 'freshness-import.json', coverage.sources['bo3-freshness-import']);
  const base = prepareReleaseHistory(await pinned(old.inventory.path, old.inventory.sha256));
  const batch = await inputs(coverage, base), first = await queueDetails(), fresh = await freshnessDetails();
  assert.deepEqual(fresh.details, old.details);
  const queue = await pinned(prefix + 'queue-import.json', old.priorReceiptSha256);
  assert.deepEqual(first.details, queue.details);
  const code = await Promise.all([codePath, 'tools/research/bo3-recovery-copy.mjs'].map(async path => ({ path, sha256: sha(await readFile(path)) })));
  const report = await isolated(async (db, before) => {
    const all = new Map([...first.observations, ...fresh.observations, ...batch.observations]);
    assert.equal(all.size, first.observations.size + fresh.observations.size + batch.observations.size);
    const [heroes, leagues] = await Promise.all([cached('heroes'), cached('leagues')]);
    const importer = new IngestionService(db, { getHeroes: async () => heroes, getLeagues: async () => leagues,
      getMatchSource: async id => { assert(all.has(id)); return all.get(id); } });
    const snapshot = () => {
      const at = new Date().toISOString();
      return new V1DataRepository(db).exportReleaseInventory({ ...base.inventory.source.request, toAt: at, snapshotAt: at }, code);
    };
    for (const [phase, ids] of [['cache', first.q.queue.cachedIds], ['full', first.q.queue.downloadIds]]) {
      const result = await ingest(db, importer, first, ids);
      assert.deepEqual(result.accepted, queue.phases[phase].accepted);
      assert.deepEqual(result.declined, queue.phases[phase].declined);
    }
    const refreshed = await ingest(db, importer, fresh, [...fresh.plan.totals.cacheIds, ...fresh.plan.totals.fetchIds]);
    assert.deepEqual(refreshed.accepted, old.accepted);
    assert.deepEqual(historySignature(prepareReleaseHistory(await snapshot())), old.history);
    console.log('Verified refreshed baseline', old.history.maps);

    const provisioner = new IdentityProvisioner(db), profiles = [];
    for (const { ref, review, target, evidence } of batch.profiles) {
      const preview = await provisioner.preview(review);
      const evidenceRef = 'review-sha256:' + preview.reviewSha256 + ';payload-sha256:' + ref.payloadSha256 + ';account:' + ref.id;
      assert(evidence.has(evidenceRef));
      assert.notEqual(preview.status, 'blocked');
      const applied = await provisioner.apply(review, preview.fingerprint);
      const again = await provisioner.preview(review);
      assert.equal((await provisioner.apply(review, again.fingerprint)).status, 'already_applied');
      profiles.push({ ...ref, target, evidenceRef, status: applied.status, repeat: 'already_applied' });
    }
    const result = await ingest(db, importer, batch, [...batch.observations.keys()]);
    assert.deepEqual(result.declined, []); assert.deepEqual(result.blocks, []);
    const stable = await state(db);
    for (const id of result.accepted) assert.equal((await importer.ingest(id)).duplicate, true, id);
    assert.deepEqual(await state(db), stable);
    assert.equal(stable.artifacts, before.artifacts); assert.equal(stable.predictions, before.predictions);
    const inventory = await snapshot(), prepared = prepareReleaseHistory(inventory);
    const byId = new Map(prepared.history.maps.map(m => [m.matchId, m]));
    for (const m of base.history.maps) assert.equal(byId.get(m.matchId)?.payloadSha256, m.payloadSha256);
    const maps = result.accepted.map(id => {
      const m = byId.get(id), archived = batch.sourceMaps.get(id);
      assert(m, 'Imported archive map is ineligible: ' + id);
      for (const k of ['payloadSha256','seriesKey','startedAtUs','completedAtUs','teamAWon','isPro']) assert.equal(m[k], archived[k]);
      for (const side of ['teamA','teamB']) assert.deepEqual(m[side].map(p => p.accountId), archived[side].map(p => p.accountId));
      return { id, payloadSha256: m.payloadSha256 };
    });
    const bytes = JSON.stringify(inventory) + '\n', hash = sha(bytes), path = '.tools/s309-bo3-recovered-' + hash.slice(0,16) + '.json';
    await saveOnce(path, bytes);
    return { format: 'bo3-lineup-recovery-import-v1', coverageHash, code, sourceBeforeAndAfter: before, stable,
      baseline: old.history, history: historySignature(prepared), inventory: { path, sha256: hash }, profiles, maps,
      duplicatesVerified: maps.length, targetSeriesScored: 0, activated: false };
  });
  await saveOnce(receiptFile, JSON.stringify(report, null, 2) + '\n');
  console.log('Recovered profiles and maps', report.profiles.length, report.maps.length);
}

async function measure(mode) {
  const coverage = await loadCoverage(), bytes = await readFile(receiptFile), receipt = JSON.parse(bytes);
  assert.equal(receipt.coverageHash, coverageHash);
  for (const ref of receipt.code) assert.equal(sha(await readFile(ref.path)), ref.sha256);
  const prepared = prepareReleaseHistory(await pinned(receipt.inventory.path, receipt.inventory.sha256));
  assert.deepEqual(historySignature(prepared), receipt.history);
  const regs = await Promise.all(Object.entries(coverage.sources).filter(([k]) => k.endsWith('-registration'))
    .map(([k,hash]) => pinned('docs/evidence/s3-09-' + k + '.json', hash)));
  const reserved = { editions: new Set(), series: new Set(), maps: new Set() };
  for (const reg of regs) {
    reg.window.editionIds.forEach(id => reserved.editions.add(id));
    for (const r of reg.rows) {
      assert(!reserved.series.has('opendota:' + r.seriesId));
      reserved.series.add('opendota:' + r.seriesId); r.mapIds.forEach(id => reserved.maps.add(id));
    }
  }
  const ctx = context(prepared, reserved), prior = new Map(coverage.rows.map(r => [r.seriesId,r]));
  const rows = regs.flatMap(reg => reg.rows.map(r => {
    const original = prior.get(r.seriesId);
    assert.equal(original.edition, r.edition);
    const row = { edition: r.edition, seriesId: r.seriesId, before: original.status };
    if (!r.included) {
      assert.equal(original.status, 'no_registered_scenario');
      return { ...row, status: original.status };
    }
    assert.equal(original.cutoffAtUs, r.scenario.cutoffAtUs);
    const result = evaluate(ctx, r.scenario);
    return { ...row, cutoffAtUs: original.cutoffAtUs, status: result.status, fingerprint: result.fingerprint,
      minimumMaps: result.feature?.coverage.minimumPlayerMaps ?? null, blockers: result.missing ?? result.short };
  }));
  assert.equal(rows.length, coverage.denominator);
  const ready = rows.filter(r => r.status === 'history_ready').length;
  const report = { format: 'bo3-lineup-recovery-coverage-v1', importSha256: sha(bytes), coverageHash,
    denominator: rows.length, registered: coverage.registered, baselineReady: coverage.ready, ready,
    recovered: rows.filter(r => r.before !== 'history_ready' && r.status === 'history_ready').length,
    lost: rows.filter(r => r.before === 'history_ready' && r.status !== 'history_ready').length,
    preStartReady: 0, targetSeriesScored: 0, activated: false, rows };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (mode === 'measure') await saveOnce(coverageFile, json);
  else assert.equal(await readFile(coverageFile, 'utf8'), json);
  console.log(mode, ready, '/', report.denominator, 'recovered', report.recovered, 'lost', report.lost);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['import','measure','verify'].includes(mode));
  if (mode === 'import') await recordImport();
  else await measure(mode);
}
