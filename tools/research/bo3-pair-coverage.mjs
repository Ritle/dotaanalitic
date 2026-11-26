import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {rosterCoplay} from '../../packages/analytics/dist/roster.js';
import {evaluatePremierStudy} from './bo3-premier-replay.mjs';
import {sha} from './bo3-premier-details.mjs';

const baselineSha256 = '9f221676fe1f813e5c79b66c10934968fb903ccabd33195979df989ab93579ea';
const registration = '50a4384';
const ids = side => side.map(player => player.playerId);

export function pairCoverage(target, maps) {
  const cutoff = BigInt(target.cutoffAtUs);
  const forbidden = new Set(target.mapIds);
  const sides = [];
  assert.equal(new Set([...ids(target.teamA), ...ids(target.teamB)]).size, 10);
  for (const map of maps) {
    assert.equal(map.isPro, true);
    assert(!forbidden.has(map.matchId) && map.seriesKey !== target.seriesKey, 'duplicate or target map');
    forbidden.add(map.matchId);
    const start = BigInt(map.startedAtUs), end = BigInt(map.completedAtUs);
    assert(start >= 0n && start < end && end < cutoff, 'history outside target cutoff');
    const a = ids(map.teamA), b = ids(map.teamB);
    assert(a.length === 5 && b.length === 5 && new Set([...a, ...b]).size === 10, 'invalid map lineups');
    const startedAtMs = Number(start / 1000n);
    sides.push({matchId: map.matchId, startedAtMs, side: 'radiant', playerIds: a},
      {matchId: map.matchId, startedAtMs, side: 'dire', playerIds: b});
  }
  // Round the cutoff up only for the millisecond API. Eligibility above uses exact microseconds.
  const cutoffMs = Number((cutoff + 999n) / 1000n);
  function lineup(side) {
    const {pairMaps, exactFiveMaps, usableHistoricSides} = rosterCoplay(ids(side), sides, cutoffMs);
    assert.equal(usableHistoricSides, sides.length, 'roster descriptor discarded a verified side');
    const counts = Object.values(pairMaps).sort((a, b) => a - b);
    assert.equal(counts.length, 10);
    return {pairMaps, exactFiveMaps, observedPairs: counts.filter(n => n > 0).length,
      intensity: counts.reduce((sum, n) => sum + Math.log2(1 + n), 0) / counts.length};
  }
  const teamA = lineup(target.teamA), teamB = lineup(target.teamB);
  const complete = teamA.observedPairs === 10 && teamB.observedPairs === 10;
  return {cutoffAtUs: target.cutoffAtUs, historyMaps: maps.length, teamA, teamB, complete,
    informative: complete && Math.abs(teamA.intensity - teamB.intensity) > 1e-9};
}

export function summarizePairCoverage(rows) {
  const ready = rows.filter(row => row.coverage !== null).map(row => row.coverage);
  const sides = ready.flatMap(row => [row.teamA, row.teamB]);
  const informative = ready.filter(row => row.informative).length;
  return {played: rows.length, ready: ready.length, sides: sides.length,
    sidesWithAllPairs: sides.filter(side => side.observedPairs === 10).length,
    sidesWithExactFive: sides.filter(side => side.exactFiveMaps > 0).length,
    observedPairs: sides.reduce((sum, side) => sum + side.observedPairs, 0), possiblePairs: sides.length * 10,
    bothComplete: ready.filter(row => row.complete).length, informative,
    meetsHalf: ready.length > 0 && 2 * informative >= ready.length};
}

async function evaluate(inventory) {
  const coverage = new Map();
  const baseline = await evaluatePremierStudy(inventory, (seriesId, target, maps) => {
    assert(!coverage.has(seriesId));
    coverage.set(seriesId, pairCoverage(target, maps));
  });
  assert.equal(sha(JSON.stringify(baseline, null, 2) + '\n'), baselineSha256);
  const rows = baseline.rows.map(({edition, seriesId, after, reasons}) => {
    assert.equal(coverage.has(seriesId), Number.isFinite(after));
    return {edition, seriesId, coverage: coverage.get(seriesId) ?? null,
      ...(coverage.has(seriesId) ? {} : {reasons})};
  });
  const pooled = summarizePairCoverage(rows);
  const editions = Object.fromEntries(Object.keys(baseline.editions)
    .map(edition => [edition, summarizePairCoverage(rows.filter(row => row.edition === edition))]));
  assert.equal(Object.keys(editions).length, 3);
  return {format: 'bo3-pair-coverage-v1', registration, baselineSha256, purpose: 'development_only',
    availability: 'actual_opening_lineups_reconstructed_and_historical_results_at_completion',
    independent: false, deployable: false, pooled, editions,
    proceedToComparison: pooled.meetsHalf && Object.values(editions).filter(e => e.meetsHalf).length >= 2, rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inventory, out, ...extra] = process.argv.slice(2);
  assert(inventory && out && !extra.length, 'expected inventory and new report path');
  const report = await evaluate(inventory);
  await writeFile(out, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({pooled: report.pooled, editions: report.editions, proceed: report.proceedToComparison}));
}
