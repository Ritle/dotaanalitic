import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { IdentityProvisioner, prepareReleaseHistory, V1DataRepository } from '../../packages/db/dist/index.js';
import { IngestionService } from '../../packages/ingestion/dist/index.js';
import { accountEvidence, context, evaluate } from './bo3-freshness-coverage.mjs';
import { freshnessDetails, prefix } from './bo3-freshness-details.mjs';
import { historySignature } from './bo3-gap-import.mjs';
import { pinned, queueDetails, saveOnce } from './bo3-history-queue-details.mjs';
import { ingest, isolated, state } from './bo3-recovery-copy.mjs';
import { cached, sha } from './wallachia-prior-replay-inputs.mjs';
import { loadProfile } from './wallachia-profile-history.mjs';

const previousHash = '7afb0e7a7ffe3352a1a74be6291b052e08f839bcf8bbe17ee8e53dbe9f7b26bd';
const accountId = '1150772339';
const matches = ['8143334361','8143798704','8145248822','8145363518'];
const receiptFile = prefix + 'wallachia-final-import.json';
const reportFile = prefix + 'wallachia-final-coverage.json';
const codePath = 'tools/research/bo3-wallachia-final-history.mjs';

async function scope() {
  const previous = await pinned(prefix + 'lineup-recovery-coverage.json', previousHash);
  const recovery = await pinned(prefix + 'lineup-recovery-import.json', previous.importSha256);
  const coverage = await pinned(prefix + 'freshness-coverage.json', previous.coverageHash);
  const registrations = await Promise.all(Object.entries(coverage.sources).filter(([key]) => key.endsWith('-registration'))
    .map(([key, hash]) => pinned('docs/evidence/s3-09-' + key + '.json', hash)));
  const reserved = { editions: new Set(), series: new Set(), maps: new Set() };
  for (const reg of registrations) {
    assert.equal(reg.window.bestOf, 3);
    reg.window.editionIds.forEach(id => reserved.editions.add(id));
    for (const row of reg.rows) {
      assert(!reserved.series.has('opendota:' + row.seriesId));
      reserved.series.add('opendota:' + row.seriesId);
      row.mapIds.forEach(id => reserved.maps.add(id));
    }
  }
  assert.equal(reserved.series.size, previous.denominator);
  return { previous, recovery, coverage, registrations, reserved };
}

async function batchFromCache(rows) {
  const observations = new Map(), metadata = new Map();
  for (const { id, payloadSha256 } of rows) {
    const obs = await cached(id);
    assert.equal(obs.source.payloadSha256, payloadSha256);
    observations.set(id, obs);
    metadata.set(id, { series_id: String(obs.data.series_id) });
  }
  return { observations, metadata };
}

async function importFour(s) {
  await assert.rejects(access(receiptFile), { code: 'ENOENT' });
  const { previous, recovery, coverage, registrations, reserved } = s;
  const base = prepareReleaseHistory(await pinned(recovery.inventory.path, recovery.inventory.sha256));
  const ref = coverage.archives.find(a => a.editions.includes('17891'));
  const archive = prepareReleaseHistory(await pinned(ref.path, ref.sha256));
  const beforeCtx = context(base, reserved), archiveCtx = context(archive, reserved);
  const registered = new Map(registrations.flatMap(reg => reg.rows.map(r => [r.seriesId, r])));
  const short = previous.rows.filter(r => r.status === 'insufficient_history');
  assert.equal(short.length, 3);
  const priorHistory = [];
  for (const row of short) {
    assert.equal(row.edition, '17891');
    assert.deepEqual(row.blockers, [accountId]);
    const { scenario } = registered.get(row.seriesId);
    const used = ctx => accountEvidence(ctx, evaluate(ctx, scenario), accountId).eligibleMapIds;
    const before = used(beforeCtx), archived = used(archiveCtx);
    assert.deepEqual(before, ['8138566223']);
    assert.deepEqual(archived, [...before, ...matches].sort());
    priorHistory.push({ seriesId: row.seriesId, cutoffAtUs: scenario.cutoffAtUs, before, archived });
  }
  const sourceMaps = matches.map(id => {
    const m = archiveCtx.maps.find(m => m.matchId === id);
    assert(m && !base.inventory.source.candidates.some(c => c.matchId === id));
    return m;
  });
  const four = await batchFromCache(sourceMaps.map(m => ({ id: m.matchId, payloadSha256: m.payloadSha256 })));
  const first = await queueDetails(), fresh = await freshnessDetails(), prior = await batchFromCache(recovery.maps);
  const code = { path: codePath, sha256: sha(await readFile(codePath)) };
  const receipt = await isolated(async (db, originalState) => {
    const all = new Map([...first.observations, ...fresh.observations, ...prior.observations, ...four.observations]);
    const [heroes, leagues] = await Promise.all([cached('heroes'), cached('leagues')]);
    const importer = new IngestionService(db, { getHeroes: async () => heroes, getLeagues: async () => leagues,
      getMatchSource: async id => { assert(all.has(id)); return all.get(id); } });
    const snapshot = () => {
      const at = new Date().toISOString();
      return new V1DataRepository(db).exportReleaseInventory({ ...base.inventory.source.request, toAt: at, snapshotAt: at }, [code]);
    };
    for (const ids of [first.q.queue.cachedIds, first.q.queue.downloadIds]) await ingest(db, importer, first, ids);
    await ingest(db, importer, fresh, [...fresh.plan.totals.cacheIds, ...fresh.plan.totals.fetchIds]);
    const provisioner = new IdentityProvisioner(db);
    for (const p of recovery.profiles) {
      const { ref, review } = await loadProfile(p.id);
      assert.equal(ref.captureSha256, p.captureSha256);
      const preview = await provisioner.preview(review);
      assert.equal('review-sha256:' + preview.reviewSha256 + ';payload-sha256:' + ref.payloadSha256 + ';account:' + p.id, p.evidenceRef);
      await provisioner.apply(review, preview.fingerprint);
    }
    await ingest(db, importer, prior, recovery.maps.map(m => m.id));
    const replayed = prepareReleaseHistory(await snapshot());
    assert.deepEqual(historySignature(replayed), recovery.history);
    const before = await state(db);
    console.log('Replayed baseline', recovery.history.maps);
    const accepted = await ingest(db, importer, four, matches);
    assert.deepEqual(accepted, { accepted: matches, declined: [], blocks: [] });
    const after = await state(db);
    for (const id of matches) assert.equal((await importer.ingest(id)).duplicate, true);
    assert.deepEqual(await state(db), after);
    assert.equal(after.maps - before.maps, matches.length);
    for (const key of ['claims','players','artifacts','predictions']) assert.equal(after[key], before[key]);
    const inventory = await snapshot(), prepared = prepareReleaseHistory(inventory);
    const byId = new Map(prepared.history.maps.map(m => [m.matchId, m]));
    // The release repository verifies labels at the time of each snapshot.
    for (const m of replayed.history.maps) {
      assert.equal(m.labelVerifiedAtUs, replayed.history.snapshotAtUs);
      assert.deepEqual(byId.get(m.matchId), { ...m, labelVerifiedAtUs: prepared.history.snapshotAtUs });
    }
    const mapEvidence = sourceMaps.map(m => {
      const observed = byId.get(m.matchId);
      for (const key of ['payloadSha256','startedAtUs','completedAtUs','seriesKey','teamAWon','isPro'])
        assert.equal(observed[key], m[key]);
      for (const side of ['teamA', 'teamB']) assert.deepEqual(observed[side].map(p => p.accountId), m[side].map(p => p.accountId));
      return { matchId: m.matchId, seriesKey: m.seriesKey, startedAtUs: m.startedAtUs, completedAtUs: m.completedAtUs,
        payloadSha256: m.payloadSha256, fetchedAt: four.observations.get(m.matchId).source.fetchedAt };
    });
    const bytes = JSON.stringify(inventory) + '\n', hash = sha(bytes), path = '.tools/s309-bo3-final-' + hash.slice(0,16) + '.json';
    await saveOnce(path, bytes);
    return { format: 'bo3-wallachia-final-import-v1', previousHash, code, archive: ref, accountId, priorHistory, mapEvidence,
      baseline: recovery.history, history: historySignature(prepared), inventory: { path, sha256: hash },
      sourceBeforeAndAfter: originalState, before, after, duplicatesVerified: matches.length, targetSeriesScored: 0, activated: false };
  });
  await saveOnce(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
}

async function measure(s, mode) {
  const bytes = await readFile(receiptFile), receipt = JSON.parse(bytes);
  assert.equal(receipt.previousHash, previousHash);
  assert.equal(receipt.code.sha256, sha(await readFile(codePath)));
  const prepared = prepareReleaseHistory(await pinned(receipt.inventory.path, receipt.inventory.sha256));
  assert.deepEqual(historySignature(prepared), receipt.history);
  const ctx = context(prepared, s.reserved), previous = new Map(s.previous.rows.map(r => [r.seriesId, r]));
  const rows = s.registrations.flatMap(reg => reg.rows.map(row => {
    const old = previous.get(row.seriesId), result = { seriesId: row.seriesId, edition: row.edition, before: old.status };
    assert.equal(row.edition, old.edition);
    if (!row.included) {
      assert.equal(old.status, 'no_registered_scenario');
      return { ...result, status: old.status };
    }
    assert.equal(row.scenario.cutoffAtUs, old.cutoffAtUs);
    const f = evaluate(ctx, row.scenario);
    const entry = { ...result, cutoffAtUs: old.cutoffAtUs, status: f.status, minimumMaps: f.feature?.coverage.minimumPlayerMaps ?? null,
      fingerprint: f.fingerprint, blockers: f.missing ?? f.short };
    if (old.status === 'insufficient_history')
      entry.playerHistory = accountEvidence(ctx, f, accountId).eligibleMapIds;
    return entry;
  }));
  assert.equal(rows.length, previous.size);
  const report = { format: 'bo3-wallachia-final-coverage-v1', previousHash, receiptSha256: sha(bytes), denominator: rows.length,
    registered: rows.filter(r => r.status !== 'no_registered_scenario').length, baselineReady: s.previous.ready,
    ready: rows.filter(r => r.status === 'history_ready').length,
    recovered: rows.filter(r => r.status === 'history_ready' && r.before !== 'history_ready').length,
    lost: rows.filter(r => r.before === 'history_ready' && r.status !== 'history_ready').length,
    preStartReady: 0, targetSeriesScored: 0, activated: false, rows };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (mode === 'verify') assert.equal(await readFile(reportFile, 'utf8'), json);
  else await saveOnce(reportFile, json);
  console.log(mode, report.ready, '/', report.denominator, 'recovered', report.recovered, 'lost', report.lost);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['import','measure','verify'].includes(mode));
  const s = await scope();
  if (mode === 'import') await importFour(s);
  else await measure(s, mode);
}
