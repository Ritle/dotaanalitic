import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const inputSha256 = 'd303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f';
const targetEditions = new Map([['19696', 59], ['19719', 55], ['19785', 14]]);

export function commonOpponents(target, history, excludedEditions = targetEditions) {
  const cutoff = BigInt(target.cutoff);
  const bySide = target.keys.map(() => new Map());
  for (const series of history) {
    if (series.id === target.id || excludedEditions.has(series.league) || BigInt(series.end) >= cutoff) continue;
    for (const [side, key] of target.keys.entries()) {
      const index = series.keys.indexOf(key);
      if (index === -1) continue;
      const opponent = series.keys[1 - index];
      if (!opponent || target.keys.includes(opponent)) continue;
      const opponents = bySide[side];
      if (!opponents.has(opponent)) opponents.set(opponent, new Set());
      opponents.get(opponent).add(series.id);
    }
  }

  const [sideA, sideB] = bySide;
  return [...sideA.keys()].filter(key => sideB.has(key)).sort().map(opponentKey => ({
    opponentKey,
    priorSeriesA: [...sideA.get(opponentKey)].sort(),
    priorSeriesB: [...sideB.get(opponentKey)].sort()
  }));
}

export function summarize(rows) {
  return {
    targets: rows.length,
    withCommonOpponent: rows.filter(row => row.commonOpponents.length > 0).length,
    distinctCommonFives: new Set(rows.flatMap(row => row.commonOpponents.map(item => item.opponentKey))).size
  };
}

export function evaluateCoverage(bytes) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'), inputSha256, 'Unexpected history SHA-256');
  const input = JSON.parse(bytes);
  assert.equal(input.format, 'series-five-history-v1');
  assert.equal(input.purpose, 'development_only');
  const targets = input.rows.filter(row => row.bestOf === 3);
  assert.equal(targets.length, 128);
  assert.equal(input.accepted.length, 585);
  for (const cohort of [input.accepted, targets]) {
    assert.equal(new Set(cohort.map(row => row.id)).size, cohort.length);
    for (const row of cohort) {
      assert.equal(row.keys.length, 2);
      assert(row.keys.every(key => /^(?:[1-9]\d*\/){4}[1-9]\d*$/.test(key)));
      assert.equal(new Set(row.keys.flatMap(key => key.split('/'))).size, 10);
    }
  }

  const rows = targets.map(({ id, league, cutoff, keys }) => ({
    id, league, cutoff, keys, commonOpponents: commonOpponents({ id, cutoff, keys }, input.accepted)
  }));
  const coverage = { all: summarize(rows) };
  for (const [league, count] of targetEditions) {
    const group = rows.filter(row => row.league === league);
    assert.equal(group.length, count);
    coverage[league] = summarize(group);
  }
  return {
    format: 'bo3-common-opponent-coverage-v1',
    purpose: input.purpose, availability: input.availability, independent: false, deployable: false,
    inputSha256, excludedEditions: [...targetEditions.keys()], coverage, rows
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input, output] = process.argv.slice(2);
  assert(input && output, 'Usage: node tools/research/bo3-common-opponent-coverage.mjs <history.json> <output.json>');
  const report = evaluateCoverage(await readFile(input));
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report.coverage, null, 2));
}
