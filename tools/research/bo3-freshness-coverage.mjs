import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder, V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';
import { historySignature } from './bo3-gap-import.mjs';
import { sha } from './bo3-gap-source.mjs';
import { identityLookup } from './bo3-history-queue.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { allowedMaps, earlierMaps } from './bo3-uniform-history.mjs';

const prefix = 'docs/evidence/s3-09-';
const sources = {
  'bo3-freshness-import': 'e5d46e7da3f3a308b64c6fd9ea3f6fa98e53ab86b5588772665e6fdc0dfba4d1',
  'bo3-queue-coverage': '1d20a9385fca2ad7ba553795054274cbf143c210b54aaf377abcf4e802ad81f4',
  'bo3-freshness-actual': 'e2526c8cfc3ebbbbbdb6d528b1c112179c68175bcefeb0ac8bd0a2face1c963a',
  'wallachia-bo3-registration': 'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c',
  'four-edition-bo3-registration': '040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe',
};
const load = key => pinned(prefix + key + '.json', sources[key]);
const minimum = V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;

export function context(prepared, reserved) {
  const { history, inventory } = prepared;
  assert.equal(history.syntheticOnly, false);
  return {
    history, maps: allowedMaps(history.maps, inventory.metadata, reserved),
    ids: identityLookup(history.identities, inventory.source.request.snapshotAt),
  };
}

export function evaluate(ctx, scenario) {
  const members = [...scenario.teamA, ...scenario.teamB];
  assert.equal(scenario.lineup.basis, 'actual_lineup_reconstructed');
  assert.equal(new Set(members.map(p => p.accountId)).size, 10);
  const missing = members.filter(p => !ctx.ids.has(p.accountId)).map(p => p.accountId);
  if (missing.length) return { status: 'identity_unavailable', missing, fingerprint: null };
  const side = team => team.map(({ accountId }) => ({ accountId, playerId: ctx.ids.get(accountId) }));
  assert.equal(new Set(members.map(p => ctx.ids.get(p.accountId))).size, 10);
  const body = { ...ctx.history, maps: earlierMaps(ctx.maps, scenario.cutoffAtUs) };
  delete body.sourceFingerprint;
  const feature = createV1FeatureBuilder({ ...body, sourceFingerprint: sha(canonicalContextJson(body)) })(
    { ...scenario, teamA: side(scenario.teamA), teamB: side(scenario.teamB) });
  const players = [...feature.teamA, ...feature.teamB];
  assert(players.every(p => p.reason === null));
  const short = players.filter(p => p.maps < minimum).map(p => p.accountId);
  assert.deepEqual(feature.reasons, short.length ? ['INSUFFICIENT_PLAYER_HISTORY'] : []);
  assert.equal(feature.status, short.length ? 'unavailable' : 'ready');
  return { status: short.length ? 'insufficient_history' : 'history_ready', short, feature, fingerprint: feature.fingerprint };
}

export function accountEvidence(ctx, assessment, accountId) {
  const playerId = ctx.ids.get(accountId) ?? null;
  const claims = ctx.history.identities.filter(i => i.externalAccountId === accountId);
  if (!playerId) return { playerId, claims, eligibleMapIds: null };
  const { feature } = assessment;
  const player = [...feature.teamA, ...feature.teamB].find(p => p.accountId === accountId);
  assert.equal(player.playerId, playerId);
  const used = new Set(feature.history.usedMatchIds);
  const eligibleMapIds = ctx.maps.filter(m => used.has(m.matchId) &&
    [...m.teamA, ...m.teamB].some(p => p.accountId === accountId && p.playerId === playerId)).map(m => m.matchId).sort();
  assert.equal(eligibleMapIds.length, player.maps);
  assert(player.identityProofIds.length && player.identityProofIds.every(id => claims.some(c => c.observationId === id)));
  return { playerId, claims, eligibleMapIds };
}

async function report() {
  const [receipt, baseline, actual, wallachia, four] = await Promise.all(Object.keys(sources).map(load));
  const registrations = [wallachia, four];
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
  assert.equal(reserved.series.size, baseline.denominator);
  assert.deepEqual(actual.inventory, receipt.inventory);
  const prepared = prepareReleaseHistory(await pinned(receipt.inventory.path, receipt.inventory.sha256));
  assert.deepEqual(historySignature(prepared), receipt.history);
  const current = context(prepared, reserved);
  const prior = new Map(baseline.rows.map(row => [row.seriesId, row]));
  const known = new Map(actual.rows.map(row => [row.seriesId, row]));
  const rows = [], archives = [];
  for (const reg of registrations) {
    const references = Object.entries(reg.sources).filter(([path]) => path.includes('/s309-wallachia-replayed-inventory-profiles'));
    assert.equal(references.length, 1);
    const [path, hash] = references[0];
    archives.push({ path, sha256: hash, editions: reg.window.editionIds });
    const archive = context(prepareReleaseHistory(await pinned(path, hash)), reserved);
    for (const { seriesId, edition, included, scenario, reasons } of reg.rows) {
      if (!included) {
        assert(!scenario && !prior.has(seriesId) && !known.has(seriesId) && reasons.length);
        rows.push({ edition, seriesId, status: 'no_registered_scenario', reasons });
        continue;
      }
      const before = prior.get(seriesId);
      assert.equal(before?.cutoffAtUs, scenario.cutoffAtUs);
      assert.equal(before.edition, edition);
      const result = evaluate(current, scenario);
      const row = { edition, seriesId, cutoffAtUs: scenario.cutoffAtUs, before: before.full.status,
        status: result.status, fingerprint: result.fingerprint };
      if (known.has(seriesId)) assert.equal(result.fingerprint, known.get(seriesId).featureSha256);
      assert.equal(known.has(seriesId), row.before === 'history_ready');
      if (result.status !== 'history_ready') {
        const archived = evaluate(archive, scenario);
        assert(archived.feature, 'Registered lineup cannot be reconstructed in its archive');
        row.blockers = (result.missing ?? result.short).map(accountId => ({
          accountId, current: accountEvidence(current, result, accountId),
          archive: accountEvidence(archive, archived, accountId),
        }));
      }
      rows.push(row);
    }
  }
  assert.equal(rows.filter(r => r.before).length, prior.size);
  const count = status => rows.filter(r => r.status === status).length;
  return { format: 'bo3-refreshed-lineup-coverage-v1', sources, inventory: receipt.inventory, archives,
    minimumMapsPerPlayer: minimum, denominator: rows.length, registered: prior.size,
    ready: count('history_ready'), identityBlocked: count('identity_unavailable'), historyShort: count('insufficient_history'),
    missingScenario: count('no_registered_scenario'), preStartReady: 0, targetSeriesScored: 0, activated: false, rows };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['build', 'verify'].includes(mode));
  const result = await report(), bytes = JSON.stringify(result, null, 2) + '\n';
  const path = prefix + 'bo3-freshness-coverage.json';
  if (mode === 'build') await saveOnce(path, bytes);
  else assert.equal(await readFile(path, 'utf8'), bytes);
  console.log(mode, result.registered, result.ready, result.identityBlocked, result.historyShort, sha(bytes));
}
