import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {pairCoverage} from './bo3-pair-coverage.mjs';
import {pinned, sha} from './bo3-premier-details.mjs';
import {evaluatePremierStudy} from './bo3-premier-replay.mjs';

const coverageSha256 = '5f8097f19895773c03c5924b91aebddaa0a8d77f7cdcd2d0ed300f11fd1761a7';
const baselineSha256 = '9f221676fe1f813e5c79b66c10934968fb903ccabd33195979df989ab93579ea';
const inventory = 'docs/evidence/s3-09-bo3-premier-inventory.json.gz';

export function compareLineups(eloDifference, coverage) {
  const baseline = eloLink(eloDifference);
  const adjustment = coverage.complete ? 10 * (coverage.teamA.intensity - coverage.teamB.intensity) : 0;
  return {eloDifference, adjustment, applied: coverage.complete, baseline, candidate: eloLink(eloDifference + adjustment)};
}

export function summarizeComparison(rows) {
  const scored = rows.filter(row => row.candidate !== null);
  const metrics = key => forecastMetrics(scored.map(row => ({teamAWon: row.teamAWon, probability: row[key]})));
  const baseline = metrics('baseline'), candidate = metrics('candidate');
  const favoriteChanged = scored.filter(row => Math.sign(row.candidate - 0.5) !== Math.sign(row.baseline - 0.5));
  return {played: rows.length, scored: scored.length, adjusted: scored.filter(row => row.applied).length,
    baseline, candidate, changedSeries: favoriteChanged.map(row => row.seriesId),
    bothImproved: scored.length > 0 && candidate.brier < baseline.brier && candidate.logLoss < baseline.logLoss};
}

export function passesDevelopmentRule(pooled, editions) {
  assert.equal(Object.keys(editions).length, 3);
  return pooled.bothImproved && Object.values(editions).filter(score => score.bothImproved).length >= 2;
}

async function evaluate() {
  const frozen = await pinned('docs/evidence/s3-09-bo3-pair-coverage.json', coverageSha256);
  assert(frozen.proceedToComparison && frozen.baselineSha256 === baselineSha256 && frozen.registration === '50a4384');
  const expected = new Map(frozen.rows.map(row => [row.seriesId, row]));
  assert.equal(expected.size, frozen.rows.length);
  const forecasts = new Map();
  const reference = await evaluatePremierStudy(inventory, (seriesId, target, maps, difference) => {
    const coverage = pairCoverage(target, maps);
    assert.deepEqual(coverage, expected.get(seriesId)?.coverage, 'changed matchup or historical inputs');
    assert(!forecasts.has(seriesId));
    forecasts.set(seriesId, compareLineups(difference, coverage));
  });
  assert.equal(sha(JSON.stringify(reference, null, 2) + '\n'), baselineSha256);
  // Join series outcomes only after computing all probabilities.
  const rows = reference.rows.map(({seriesId, edition, teamAWon, reasons, after}) => {
    const registered = expected.get(seriesId);
    assert.equal(registered?.edition, edition);
    const forecast = forecasts.get(seriesId);
    if (forecast === undefined) {
      assert(registered.coverage === null && after === null);
      assert.deepEqual(reasons, registered.reasons);
      return {seriesId, edition, baseline: null, candidate: null, reasons};
    }
    assert.equal(forecast.baseline, after);
    return {seriesId, edition, ...forecast, teamAWon};
  });
  const pooled = summarizeComparison(rows);
  const editions = Object.fromEntries(Object.keys(frozen.editions).map(id =>
    [id, summarizeComparison(rows.filter(row => row.edition === id))]));
  assert.equal(rows.length, 144);
  assert.equal(pooled.scored, 138);
  assert.equal(pooled.adjusted, 108);
  return {format: 'bo3-pair-comparison-v1', purpose: 'development_only', independent: false, deployable: false,
    registration: frozen.registration, availability: frozen.availability, coverageSha256, baselineSha256,
    additionalInventorySha256: reference.additionalInventorySha256, eloPerIntensityUnit: 10, pooled, editions,
    passedDevelopmentRule: passesDevelopmentRule(pooled, editions), rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out, ...extra] = process.argv.slice(2);
  assert(out && !extra.length, 'expected new output path');
  const report = await evaluate();
  const bytes = JSON.stringify(report, null, 2) + '\n';
  await writeFile(out, bytes, {flag: 'wx'});
  console.log(JSON.stringify({sha256: sha(bytes), scored: report.pooled.scored, passed: report.passedDevelopmentRule}));
}
