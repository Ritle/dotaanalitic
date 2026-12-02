import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { evaluateCoverage } from './bo3-common-opponent-coverage.mjs';
import { compareAdjustment, wonPriorSeries } from './bo3-rematch-adjustment.mjs';
import { pinned, sha } from './bo3-premier-details.mjs';

const historyFile = '.tools/s3-09-series-five-history.json';
const baselineFile = '.tools/s309-bo3-rematch-adjustment-r1.json';
const baselineSha = 'c369ae163162381df6f57145f5cfa28dd605b7ac341c92899447ec4a5efab1ea';
const coverageSha = 'd6fe1f5318687d58fe3b7ed84057b7d58cb1b955d860ba071d0ac14ce6bcdc94';

export function scoreCommonOpponents(target, seriesById, probability) {
  assert(Number.isFinite(probability) && probability >= 0 && probability <= 1);
  const opponents = target.commonOpponents.map(({ opponentKey, priorSeriesA, priorSeriesB }) => {
    function winsAgainst(key, ids) {
      assert(ids.length > 0 && ids.length === new Set(ids).size);
      return ids.filter(id => {
        const series = seriesById.get(id);
        assert(series && series.keys.includes(opponentKey) && BigInt(series.end) < BigInt(target.cutoff));
        return wonPriorSeries(key, series);
      }).length;
    }
    return { opponentKey, priorSeriesA, priorSeriesB,
      winsA: winsAgainst(target.keys[0], priorSeriesA), winsB: winsAgainst(target.keys[1], priorSeriesB) };
  });
  const sum = opponents.reduce((total, row) =>
    total + (row.winsA / row.priorSeriesA.length - row.winsB / row.priorSeriesB.length), 0);
  const delta = Math.max(-0.05, Math.min(0.05, sum / (2 * (8 + opponents.length))));
  return { opponents, adjusted: probability + 4 * probability * (1 - probability) * delta };
}

function summarize(rows) {
  const changed = rows.filter(r => Math.sign(r.control - 0.5) !== Math.sign(r.adjusted - 0.5));
  return { ...compareAdjustment(rows), changedFavorites: changed.map(r => r.id) };
}

export async function evaluate() {
  const [historyBytes, baseline] = await Promise.all([readFile(historyFile), pinned(baselineFile, baselineSha)]);
  const coverage = evaluateCoverage(historyBytes);
  assert.equal(sha(JSON.stringify(coverage, null, 2) + '\n'), coverageSha);
  const history = JSON.parse(historyBytes);
  const seriesById = new Map(history.accepted.map(row => [row.id, row]));
  const controlById = new Map(baseline.rows.map(row => [row.id, row]));
  assert.equal(controlById.size, baseline.rows.length);
  assert.equal(controlById.size, coverage.rows.length);
  assert.equal(baseline.inputs.history[1], coverage.inputSha256);
  const rows = coverage.rows.map(target => {
    const control = controlById.get(target.id);
    assert(control && control.league === target.league && control.cutoff === target.cutoff);
    assert.deepEqual(control.keys, target.keys);
    const forecast = scoreCommonOpponents(target, seriesById, control.control);
    const outcome = seriesById.get(target.id);
    assert(outcome.bestOf === 3 && outcome.league === target.league && outcome.keys.includes(target.keys[1]));
    const winner = wonPriorSeries(target.keys[0], outcome) ? 'A' : 'B';
    assert.equal(winner, control.winner);
    return { id: target.id, league: target.league, cutoff: target.cutoff, keys: target.keys,
      control: control.control, ...forecast, winner };
  });
  function groups(group) {
    return { all: summarize(group), covered: summarize(group.filter(r => r.opponents.length)) };
  }
  const overall = groups(rows);
  const editions = Object.fromEntries([...Map.groupBy(rows, r => r.league)].map(([id, group]) => [id, groups(group)]));
  assert.deepEqual(overall.all.control, baseline.overall.all.control);
  assert.equal(overall.covered.n, coverage.coverage.all.withCommonOpponent);
  const improvedEditions = Object.values(editions).filter(e => e.all.bothLower).length;
  return { format: 'bo3-common-opponent-adjustment-v1', protocolCommit: '62fd828', purpose: 'development_only',
    independent: false, deployable: false, availability: history.availability,
    inputs: { history: [historyFile, coverage.inputSha256], baseline: [baselineFile, baselineSha], coverageSha },
    overall, editions, improvedEditions,
    advanceToOtherDevelopmentEditions: overall.all.bothLower && overall.covered.bothLower && improvedEditions >= 2,
    rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length, 'Expected one new output path');
  const result = await evaluate();
  const body = JSON.stringify(result, null, 2) + '\n';
  await writeFile(output, body, { flag: 'wx' });
  console.log(sha(body), JSON.stringify({ overall: result.overall, editions: result.editions }));
}
