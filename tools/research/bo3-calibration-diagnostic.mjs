import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { seriesCandidateProbability } from '../../packages/prediction/dist/series/candidate.js';
import { midpointProbability } from './bo3-midpoint-development.mjs';

const evidence = new URL('../../docs/evidence/', import.meta.url);
const output = new URL('s3-09-bo3-calibration-diagnostic.json', evidence);
const sources = {
  'bo3-midpoint-development': '307bc4ad12514ef4942345a2837c90fa5adc9af938d08bcec1816655af541ebe',
  'wallachia-bo3-registration': 'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c',
  'wallachia-bo3-terminal-assessment': '9e0d17af2517aa1f41199423cd78347172af77121fec0b8af672899f4c7d21de',
  'four-edition-bo3-registration': '040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe',
  'four-edition-bo3-terminal-assessment': '161a902439c91955e308b1f0bba7786935b2e4fd1158474023e5699513af8211',
};
const variants = ['map', 'midpoint', 'series'];
const calibrationEdges = [0, 0.2, 0.4, 0.6, 0.8, 1];
const favoriteEdges = [0.5, 0.6, 0.7, 0.8, 0.9, 1];

async function load(slug) {
  const data = await readFile(new URL('s3-09-' + slug + '.json', evidence));
  assert.equal(createHash('sha256').update(data).digest('hex'), sources[slug], slug);
  return JSON.parse(data);
}

function bins(rows, edges, value, summarize) {
  return edges.slice(0, -1).map((lower, i) => {
    const upper = edges[i + 1];
    const group = rows.filter(r => value(r) >= lower && (value(r) < upper || upper === 1));
    return { lower, upper, n: group.length, ...summarize(group) };
  });
}

const mean = (rows, value) => rows.length ? rows.reduce((s, r) => s + value(r), 0) / rows.length : null;

export function diagnose(rows) {
  const models = {};
  for (const key of variants) {
    const observations = rows.map(r => ({ probability: r[key], teamAWon: r.teamAWon }));
    const { correct, ties, accuracy, brier, logLoss } = forecastMetrics(observations);
    const calibration = bins(rows, calibrationEdges, r => r[key], group => ({
      meanProbability: mean(group, r => r[key]), observedRate: mean(group, r => Number(r.teamAWon)),
    }));
    const ece = rows.length ? calibration.reduce((s, b) =>
      s + (b.n ? b.n * Math.abs(b.meanProbability - b.observedRate) : 0), 0) / rows.length : null;
    models[key] = { correct, ties, accuracy, brier, logLoss, ece,
      signedBias: mean(rows, r => r[key] - Number(r.teamAWon)), calibration };
  }
  // Common bins keep the same series in each comparison, even if a transform moves a prediction across a bin edge.
  const favorites = rows.filter(r => r.map !== 0.5);
  const favoriteBands = bins(favorites, favoriteEdges, r => Math.max(r.map, 1 - r.map), group => ({
    wins: group.filter(r => (r.map > 0.5) === r.teamAWon).length,
    observedRate: mean(group, r => Number((r.map > 0.5) === r.teamAWon)),
    meanConfidence: Object.fromEntries(variants.map(k => [k, mean(group, r => Math.max(r[k], 1 - r[k]))])),
  }));
  return { n: rows.length, models, favoriteBands };
}

function observation(row, teamAWon, edition, seriesId) {
  assert.equal(typeof teamAWon, 'boolean');
  assert(Number.isFinite(row.eloDifference));
  const map = eloLink(row.eloDifference), midpoint = midpointProbability(map), series = seriesCandidateProbability(map, 3);
  if (row.probabilities) assert.deepEqual(row.probabilities, { map, candidate: midpoint, previousBo3: series, constant: 0.5 });
  return { edition, seriesId, mapIds: row.mapIds, teamAWon, map, midpoint, series };
}

function matchMetrics(actual, reference) {
  for (const k of ['correct', 'ties', 'brier', 'logLoss', 'ece']) assert(Math.abs(actual[k] - reference[k]) < 1e-12, k);
}

async function report() {
  const dev = await load('bo3-midpoint-development');
  const initial = dev.rows.filter(r => r.eloDifference !== null)
    .map(r => observation(r, r.teamAWon, dev.leagueId, r.seriesKey.replace(/^opendota:/, '')));
  const rows = [...initial];
  const cohorts = { dreamleague: { denominator: dev.denominator, ...diagnose(initial) } };
  for (const k of variants) matchMetrics(cohorts.dreamleague.models[k], dev.models[k]);
  for (const slug of ['wallachia', 'four-edition']) {
    const regKey = slug + '-bo3-registration';
    const [reg, terminal] = await Promise.all([load(regKey), load(slug + '-bo3-terminal-assessment')]);
    assert.equal(terminal.registrationSha256, sources[regKey]);
    const labels = new Map(terminal.labels.map(l => [l.seriesId, l]));
    const selected = reg.rows.filter(r => r.included);
    assert.equal(labels.size, terminal.labels.length);
    assert.deepEqual([...labels.keys()].sort(), selected.map(r => r.seriesId).sort());
    const group = selected.filter(r => labels.get(r.seriesId).status === 'verified').map(r => {
      const label = labels.get(r.seriesId);
      assert.deepEqual(label.maps.map(m => m.mapId).sort(), r.mapIds.toSorted());
      return observation(r, label.teamAWon, r.edition, r.seriesId);
    });
    const stats = diagnose(group);
    matchMetrics(stats.models.map, terminal.assessment.map);
    matchMetrics(stats.models[slug === 'wallachia' ? 'series' : 'midpoint'], terminal.assessment.model);
    if (slug === 'four-edition') matchMetrics(stats.models.series, terminal.assessment.descriptivePreviousBo3);
    cohorts[slug] = { denominator: reg.denominator, ...stats };
    rows.push(...group);
  }
  assert.equal(new Set(rows.map(r => r.seriesId)).size, rows.length);
  const maps = rows.flatMap(r => r.mapIds);
  assert.equal(new Set(maps).size, maps.length);
  const editions = [...new Set(rows.map(r => r.edition))].sort();
  return { format: 'bo3-exposed-calibration-diagnostic-v1', independent: false, deployable: false,
    lineupBasis: 'historical_first_map_reconstructed', sources, cohorts, pooled: diagnose(rows),
    byEdition: Object.fromEntries(editions.map(id => [id, diagnose(rows.filter(r => r.edition === id))])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  assert(process.argv.length === 3 && ['build', 'verify'].includes(mode));
  const data = await report();
  if (mode === 'build') await writeFile(output, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  else assert.deepEqual(data, JSON.parse(await readFile(output)));
  console.log(mode, data.pooled.n, 'series across', Object.keys(data.byEdition).length, 'editions');
}
