import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';

const input = 'docs/evidence/s3-09-bo3-queue-quality.json';
const sourceSha256 = '98d000236d80d2ad5cced1529da03a2431a8c66ec6b930f54f8280b376e33357';
const output = 'docs/evidence/s3-09-bo3-queue-calibration.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function calibration(tenths, width) {
  const bins = [];
  let n = 0, predicted = 0, wins = 0, absoluteError = 0;
  for (let i = 0; i < tenths.length; i += width) {
    const group = tenths.slice(i, i + width);
    const size = group.reduce((sum, b) => sum + b.n, 0);
    const p = group.reduce((sum, b) => sum + b.n * (b.meanProbability ?? 0), 0);
    const y = group.reduce((sum, b) => sum + Math.round(b.n * (b.observedWinRate ?? 0)), 0);
    bins.push({ lower: group[0].lower, upper: group.at(-1).upper, n: size, wins: y,
      meanProbability: size ? p / size : null, observedWinRate: size ? y / size : null });
    n += size; predicted += p; wins += y; absoluteError += Math.abs(p - y);
  }
  return { n, wins, meanProbability: n ? predicted / n : null, observedWinRate: n ? wins / n : null,
    signedBias: n ? (predicted - wins) / n : null, ece: n ? absoluteError / n : null, bins };
}

export function orientations(rows, key) {
  const teamA = rows.map(r => ({ probability: r[key], teamAWon: r.teamAWon }));
  const teamMetrics = forecastMetrics(teamA);
  const favorites = teamA.filter(r => r.probability !== 0.5).map(r => ({
    probability: Math.max(r.probability, 1 - r.probability),
    teamAWon: (r.probability > 0.5) === r.teamAWon, favoriteIsA: r.probability > 0.5,
  }));
  const favoriteCalibration = observations => calibration(forecastMetrics(observations).reliability.slice(5), 1);
  return { ties: teamMetrics.ties, teamA: calibration(teamMetrics.reliability, 2),
    teamATenthsEce: calibration(teamMetrics.reliability, 1).ece, favorite: favoriteCalibration(favorites),
    favoriteWhenA: favoriteCalibration(favorites.filter(r => r.favoriteIsA)),
    favoriteWhenB: favoriteCalibration(favorites.filter(r => !r.favoriteIsA)) };
}

export function stability(rows) {
  assert.equal(new Set(rows.map(r => r.seriesId)).size, rows.length);
  const editions = [...new Set(rows.map(r => r.edition))].sort();
  const summarize = subset => ({ n: subset.length, before: orientations(subset, 'before'), after: orientations(subset, 'after') });
  const omissions = editions.map(edition => {
    const included = rows.filter(r => r.edition !== edition);
    return { omittedEdition: edition, omittedCount: rows.length - included.length, ...summarize(included) };
  });
  return { pooled: summarize(rows), omissions };
}

async function run(mode) {
  assert(['build', 'verify'].includes(mode));
  const bytes = await readFile(input);
  assert.equal(sha(bytes), sourceSha256);
  const source = JSON.parse(bytes);
  assert(source.developmentOnly && !source.prospective && !source.activated);
  const { pooled, omissions } = stability(source.rows);
  assert.equal(pooled.n + source.excluded.length, source.denominator);
  assert.deepEqual(omissions.map(o => o.omittedEdition), Object.keys(source.editions).sort());
  for (const key of ['before', 'after']) {
    assert(Math.abs(pooled[key].teamA.ece - source.paired[key].ece) < 1e-12);
    assert.equal(pooled[key].favorite.wins, source.paired[key].correct);
  }
  const report = { format: 'bo3-queue-calibration-sensitivity-v1', developmentOnly: true, activated: false,
    source: input, sourceSha256, codeSha256: sha(await readFile(new URL(import.meta.url))),
    denominator: source.denominator, excluded: source.excluded.length, signedBias: 'mean_probability_minus_observed_rate',
    lineupBasis: source.lineupBasis, pooled, omissions };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (mode === 'build') await writeFile(output, json, { flag: 'wx' });
  else assert.equal(await readFile(output, 'utf8'), json);
  console.log(mode, pooled.n, omissions.length, sha(json));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await run(process.argv[2]);
