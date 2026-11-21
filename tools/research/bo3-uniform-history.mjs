import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory, resolveIdentity } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder, V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';

const output = 'docs/evidence/s3-09-bo3-uniform-history.json';
const inventoryPath = '.tools/s309-wallachia-local-inventory-r1.json';
const policyPath = 'tools/research/bo3-uniform-history-policy.json';
const sources = {
  [inventoryPath]: '6959b6e2bac60e3ec471b87ed65c36b1bba1e1d61bb445d4aa88d5d3fe0a6de8',
  [policyPath]: '6db92b8ef7cce2f414a80f7778291f1ef53628392b8095a717fff87ddfc5f0f5',
  'docs/evidence/s3-09-wallachia-bo3-registration.json': 'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c',
  'docs/evidence/s3-09-four-edition-bo3-registration.json': '040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe',
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function pinned(path) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), sources[path], path);
  return JSON.parse(bytes);
}

export function allowedMaps(maps, metadata, reserved) {
  const leagues = new Map(metadata.map(m => [m.matchId, m.leagueId]));
  return maps.filter(m => {
    const league = leagues.get(m.matchId);
    return /^[1-9]\d*$/.test(league) && !reserved.editions.has(league) &&
      !reserved.series.has(m.seriesKey) && !reserved.maps.has(m.matchId);
  });
}

export function earlierMaps(maps, cutoffAtUs) {
  const cutoff = BigInt(cutoffAtUs);
  return maps.filter(m => BigInt(m.startedAtUs) < cutoff && BigInt(m.completedAtUs) < cutoff);
}

export function preStartEvidence(scenario, snapshotAtUs, decisionAtUs) {
  return decisionAtUs != null && BigInt(decisionAtUs) < BigInt(scenario.cutoffAtUs) &&
    BigInt(snapshotAtUs) <= BigInt(decisionAtUs) && ['manual','expected'].includes(scenario.lineup.basis) &&
    BigInt(scenario.lineup.selectedAtUs) <= BigInt(decisionAtUs) && !!scenario.lineup.source && !!scenario.lineup.revision;
}

function summarize(rows) {
  const count = predicate => rows.filter(predicate).length;
  return { allSeries: rows.length, missingScenario: count(r => !r.lineupBasis),
    selectedScenarios: count(r => !!r.lineupBasis), reconstructed: count(r => r.lineupBasis === 'actual_lineup_reconstructed'),
    identityBlocked: count(r => r.status === 'identity_unavailable'),
    historyShort: count(r => r.status === 'insufficient_history'),
    conditionalHistoryReady: count(r => r.status === 'history_ready'), preStartReady: count(r => r.preStartReady) };
}

async function build() {
  const policy = await pinned(policyPath);
  assert.equal(policy.minimumCompletedMapsPerPlayer, V1_FEATURE_POLICY.minCompletedProMapsPerPlayer);
  const { inventory, history } = prepareReleaseHistory(await pinned(inventoryPath));
  assert(!history.syntheticOnly);
  const registrations = await Promise.all(Object.keys(sources).filter(p => p.endsWith('-registration.json')).map(pinned));
  const reserved = { editions: new Set(), series: new Set(), maps: new Set() };
  for (const reg of registrations) {
    assert.equal(reg.window.bestOf, 3);
    assert.equal(reg.rows.length, reg.denominator);
    for (const id of reg.window.editionIds) reserved.editions.add(id);
    for (const r of reg.rows) {
      assert(!reserved.series.has('opendota:' + r.seriesId));
      reserved.series.add('opendota:' + r.seriesId);
      for (const id of r.mapIds) reserved.maps.add(id);
    }
  }
  const maps = allowedMaps(history.maps, inventory.metadata, reserved);
  const identities = new Map();
  function lookup(account) {
    if (!identities.has(account)) identities.set(account, resolveIdentity(history.identities, account, null));
    return identities.get(account);
  }
  const rows = [];
  for (const reg of registrations) for (const r of reg.rows) {
    const base = { edition: r.edition, seriesId: r.seriesId, preStartReady: false };
    if (!r.included) {
      assert(!r.scenario && r.reasons.length);
      rows.push({ ...base, status: 'no_registered_scenario', registrationReasons: r.reasons });
      continue;
    }
    const s = r.scenario;
    assert.equal(s.lineup.basis, 'actual_lineup_reconstructed');
    assert.equal(BigInt(Date.parse(r.cutoffAt)) * 1000n, BigInt(s.cutoffAtUs));
    assert(r.mapIds.includes(s.targetMatchId));
    const accounts = [...s.teamA, ...s.teamB].map(p => p.accountId);
    assert.equal(new Set(accounts).size, 10);
    const missing = accounts.filter(id => !lookup(id).playerId);
    const context = { ...base, cutoffAtUs: s.cutoffAtUs, lineupBasis: s.lineup.basis, selectedAtUs: s.lineup.selectedAtUs,
      preStartDecisionAtUs: null };
    if (missing.length) {
      rows.push({ ...context, status: 'identity_unavailable', missing: missing.map(accountId => ({ accountId, status: lookup(accountId).status })) });
      continue;
    }
    const local = team => team.map(({ accountId }) => ({ accountId, playerId: lookup(accountId).playerId }));
    if (new Set(accounts.map(id => lookup(id).playerId)).size !== 10) {
      rows.push({ ...context, status: 'identity_unavailable', reasons: ['NON_DISTINCT_PLAYERS'] });
      continue;
    }
    const body = { ...history, maps: earlierMaps(maps, s.cutoffAtUs) };
    delete body.sourceFingerprint;
    const features = createV1FeatureBuilder({ ...body, sourceFingerprint: sha(canonicalContextJson(body)) })(
      { ...s, teamA: local(s.teamA), teamB: local(s.teamB) });
    const players = [...features.teamA, ...features.teamB];
    const short = players.filter(p => p.maps < policy.minimumCompletedMapsPerPlayer).map(p => ({ accountId: p.accountId, maps: p.maps }));
    const reasons = features.reasons;
    assert(reasons.every(x => ['LINEUP_AFTER_SNAPSHOT','INSUFFICIENT_PLAYER_HISTORY','CROSS_ACCOUNT_HISTORY_UNSUPPORTED',
      'IDENTITY_CONFLICT','IDENTITY_UNVERIFIED'].includes(x)));
    const identityIssues = players.filter(p => p.reason).map(p => ({ accountId: p.accountId, reason: p.reason }));
    const status = identityIssues.length ? 'identity_unavailable' : short.length ? 'insufficient_history' : 'history_ready';
    rows.push({ ...context, status, identityIssues, short, minimumMaps: features.coverage.minimumPlayerMaps,
      preStartReady: status === 'history_ready' && preStartEvidence(s, history.snapshotAtUs, context.preStartDecisionAtUs),
      featureReasons: reasons, eligibleHistoryMaps: features.coverage.nRaw, fingerprint: features.fingerprint });
  }
  return { format: 'bo3-uniform-history-feasibility-v1', policy: policy.version, sources,
    codeSha256: sha(await readFile(new URL(import.meta.url))), historyFromUs: history.warmupFromAtUs,
    inventorySnapshotAtUs: history.snapshotAtUs, candidateMaps: inventory.metadata.length, preparedMaps: history.maps.length,
    allowedMaps: maps.length, developmentOnly: true, targetOutcomesScored: false, activated: false,
    totals: summarize(rows), editions: Object.fromEntries([...reserved.editions].map(id => [id, summarize(rows.filter(r => r.edition === id))])), rows };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['build','verify'].includes(mode));
  const report = await build(), bytes = JSON.stringify(report, null, 2) + '\n';
  if (mode === 'build') await writeFile(output, bytes, { flag: 'wx' });
  else assert.equal(await readFile(output, 'utf8'), bytes);
  console.log(mode, report.totals, sha(bytes));
}
