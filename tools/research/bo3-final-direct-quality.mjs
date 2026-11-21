import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { context, evaluate } from './bo3-freshness-coverage.mjs';
import { canonicalRow } from './bo3-freshness-transform.mjs';
import { compare } from './bo3-gap-comparison.mjs';
import { sha } from './bo3-gap-source.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { orientations } from './bo3-queue-calibration.mjs';
import { verifiedWinner } from './bo3-queue-quality.mjs';

const root = 'docs/evidence/s3-09-';
const coverageHash = 'f1749b0b34bf6a23a8b290cc1c7b1a8cce6222536768db15048b28bd140c4c1d';
const earlierHash = '52d6f67649f5b497aceb9ceefca600eafa26c10965ff71d841f068e6a51c8809';
const output = root + 'bo3-final-direct-quality.json';

function teamDirectory(inventory) {
  const meta = new Map(inventory.metadata.map(m => [m.matchId, m]));
  const teams = new Map();
  for (const m of inventory.source.candidates) {
    for (const side of ['radiant', 'dire']) {
      const provider = meta.get(m.matchId)[side + 'ProviderTeamId'], canonical = m[side + 'TeamId'];
      if (!provider || !canonical) continue;
      if (teams.has(provider)) assert.equal(teams.get(provider), canonical);
      teams.set(provider, canonical);
    }
  }
  return teams;
}

export function summary(rows) {
  const { before: constant, after: direct, delta } = compare(rows.map(r => ({ ...r, before: 0.5, after: r.probability })));
  return { direct, constant, delta: { brier: delta.brier, logLoss: delta.logLoss }, favorite: orientations(rows, 'probability').favorite };
}

// Draw the same whole series for both methods. The caller supplies chronological order.
export function pairedUpper(rows, rules) {
  const { pairedDraws, seed, upperQuantile, rng, quantileInterpolation, unit } = rules.bootstrap;
  assert(rng === 'Mulberry32' && unit === 'series' && quantileInterpolation === 'linear_index_n_minus_one_times_q');
  assert(rows.length && new Set(rows.map(r => r.seriesId)).size === rows.length);
  const values = rows.map(({ probability, teamAWon }) => {
    const y = Number(teamAWon), p = Math.min(1 - rules.probabilityClip, Math.max(rules.probabilityClip, probability));
    return { brier: (probability - y) ** 2 - 0.25, logLoss: (y ? -Math.log(p) : -Math.log1p(-p)) - Math.log(2),
      gap: probability - y, bin: rules.bins.slice(1).findIndex(top => probability < top || top === 1) };
  });
  let state = seed >>> 0;
  function index() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * values.length);
  }
  const brier = [], loss = [], ece = [];
  for (let i = 0; i < pairedDraws; i++) {
    let b = 0, l = 0;
    const gaps = Array(rules.bins.length - 1).fill(0);
    for (let j = 0; j < values.length; j++) {
      const v = values[index()];
      b += v.brier; l += v.logLoss; gaps[v.bin] += v.gap;
    }
    brier.push(b / values.length); loss.push(l / values.length);
    ece.push(gaps.reduce((sum, g) => sum + Math.abs(g), 0) / values.length);
  }
  function upper(list) {
    list.sort((a,b) => a-b);
    const rank = (list.length - 1) * upperQuantile, low = Math.floor(rank);
    return list[low] + (rank - low) * (list[Math.ceil(rank)] - list[low]);
  }
  return { deltaBrier: upper(brier), deltaLogLoss: upper(loss), directEce: upper(ece) };
}

async function run() {
  const coverage = await pinned(root + 'bo3-wallachia-final-coverage.json', coverageHash);
  const receipt = await pinned(root + 'bo3-wallachia-final-import.json', coverage.receiptSha256);
  const earlier = await pinned(root + 'bo3-freshness-series-transform.json', earlierHash);
  const policy = await pinned('tools/research/series-validation-policy.json', earlier.policyHash);
  const prepared = prepareReleaseHistory(await pinned(receipt.inventory.path, receipt.inventory.sha256));
  const directory = teamDirectory(prepared.inventory);
  const prior = new Map(earlier.rows.map(r => [r.seriesId,r]));
  const measured = new Map(coverage.rows.map(r => [r.seriesId,r]));
  const reserved = { editions: new Set(), series: new Set(), maps: new Set() };
  const targets = [], exclusions = [];
  for (const [scope, hash] of Object.entries(earlier.terminalHashes)) {
    const terminal = await pinned(root + scope + '-bo3-terminal-assessment.json', hash);
    const reg = await pinned(root + scope + '-bo3-registration.json', terminal.registrationSha256);
    const labels = new Map(terminal.labels.map(l => [l.seriesId, l]));
    assert.equal(reg.window.bestOf, 3);
    assert.equal(labels.size, terminal.labels.length);
    assert.equal(labels.size, reg.rows.filter(r => r.included).length);
    reg.window.editionIds.forEach(e => reserved.editions.add(e));
    for (const r of reg.rows) {
      assert(!reserved.series.has('opendota:' + r.seriesId));
      reserved.series.add('opendota:' + r.seriesId); r.mapIds.forEach(id => reserved.maps.add(id));
      const m = measured.get(r.seriesId);
      assert.equal(m.edition, r.edition);
      if (r.included) {
        assert.equal(m.status, 'history_ready');
        assert.equal(m.cutoffAtUs, r.scenario.cutoffAtUs);
        targets.push({ scope, r, m, label: labels.get(r.seriesId) });
      } else {
        assert.equal(m.status, 'no_registered_scenario');
        exclusions.push({ edition: r.edition, seriesId: r.seriesId, reasons: r.reasons });
      }
    }
  }
  assert.equal(reserved.series.size, coverage.denominator);
  assert.equal(measured.size, reserved.series.size);
  assert.equal(targets.length, coverage.ready);
  const ctx = context(prepared, reserved);
  const rows = targets.map(({ scope, r, m, label }) => {
    const features = evaluate(ctx, r.scenario);
    assert.equal(features.status, 'history_ready'); assert.equal(features.fingerprint, m.fingerprint);
    const difference = features.feature.features.eloDifference;
    const winner = verifiedWinner(r, label);
    const n = canonicalRow({ ...r, cutoffAtUs: m.cutoffAtUs, teamAWon: winner, after: eloLink(difference), eloDifference: difference },
      scope === 'wallachia' ? directory.get(r.teamAId) : r.teamACanonicalId,
      scope === 'wallachia' ? directory.get(r.teamBId) : r.teamBCanonicalId);
    const old = prior.get(r.seriesId);
    if (old) {
      for (const key of ['edition','cutoffAtUs','teamAId','teamBId','teamAWon']) assert.equal(n[key], old[key]);
    }
    return { seriesId: r.seriesId, edition: r.edition, cutoffAtUs: m.cutoffAtUs, teamAId: n.teamAId, teamBId: n.teamBId,
      canonicalA: n.canonicalA, canonicalB: n.canonicalB, teamAWon: n.teamAWon, eloDifference: n.eloDifference,
      probability: n.map, previousProbability: old?.map ?? null, featureSha256: features.fingerprint };
  }).sort((a,b) => Number(BigInt(a.cutoffAtUs)-BigInt(b.cutoffAtUs)) || Number(BigInt(a.seriesId)-BigInt(b.seriesId)));
  const original = rows.filter(r => r.previousProbability !== null), recovered = rows.filter(r => r.previousProbability === null);
  assert.equal(original.length, prior.size); assert.equal(prior.size, earlier.evaluated);
  const all = summary(rows);
  return { format: 'bo3-final-direct-development-quality-v1', developmentOnly: true, independent: false, prospective: false,
    activated: false, lineupBasis: 'actual_lineup_reconstructed', model: 'eloLink(eloDifference)', coverageHash,
    receiptSha256: coverage.receiptSha256, earlierHash, terminalHashes: earlier.terminalHashes, policyHash: earlier.policyHash,
    codeSha256: sha(await readFile(new URL(import.meta.url))), inventory: receipt.inventory,
    denominator: coverage.denominator, evaluated: rows.length, excluded: exclusions, all,
    original: summary(original), restored: summary(recovered),
    previousOnOriginal: summary(original.map(r => ({ ...r, probability: r.previousProbability }))).direct,
    editions: Object.fromEntries([...reserved.editions].sort().map(e => [e,summary(rows.filter(r => r.edition === e))])),
    bootstrap: policy.evaluation.bootstrap, upper95: pairedUpper(rows, policy.evaluation), rows };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2]; assert(['build','verify'].includes(mode));
  const result = await run(), bytes = JSON.stringify(result, null, 2) + '\n';
  if (mode === 'build') await saveOnce(output, bytes);
  else assert.equal(await readFile(output, 'utf8'), bytes);
  console.log(mode, result.evaluated, result.all.direct.correct, result.upper95);
}
