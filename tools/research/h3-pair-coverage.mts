/** Research-only bridge. Consume the approved histories and model coefficients in memory. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DRAFT_HERO_CONTEXT_POLICY, summarizeDraftHeroHistory} from './draft-hero-context-feature.mts';
import {sigmoid} from './player-hero-inference.mts';

type HistoricalMap = Parameters<typeof summarizeDraftHeroHistory>[0][number];
type Summary = ReturnType<typeof summarizeDraftHeroHistory>;
type Target = {
  matchId: string; teams: [number[], number[]]; historyIds: string[];
  expected: number[]; coverage: Summary['coverage'];
};
type Input =
  | {mode: 'project'; targets: Target[]; history: Record<string, HistoricalMap>}
  | {mode: 'parity'; models: {weights: number[]; scales: number[]; vectors: number[][]}[]};

function aggregate(rows: Summary['alliesA'], possible: number) {
  assert.equal(rows.length, possible);
  const known = rows.filter(r => r.nRaw > 0);
  assert(rows.every(r => r.nRaw ? Number.isFinite(r.adjustedEdge) : r.adjustedEdge === null));
  if (!known.length) return {mean: null, weighted: null};
  const sum = known.reduce((s, r) => s + r.adjustedEdge!, 0);
  return {mean: sum / known.length, weighted: sum / possible};
}

function extract(history: HistoricalMap[], a: number[], b: number[]) {
  const d = summarizeDraftHeroHistory(history, a, b);
  const left = aggregate(d.alliesA, 10);
  const right = aggregate(d.alliesB, 10);
  const counter = aggregate(d.enemies, 25);
  const adjusted = [left.weighted === null || right.weighted === null ? null : left.weighted - right.weighted,
    counter.weighted];
  const raw = DRAFT_HERO_CONTEXT_POLICY.featureOrder.map(k => d.features[k]);
  return {means: [left.mean, right.mean, counter.mean], adjusted, raw, coverage: d.coverage};
}

function project(target: Target, maps: Record<string, HistoricalMap>) {
  const [a, b] = target.teams;
  assert(a.length === 5 && b.length === 5 && new Set([...a, ...b]).size === 10);
  assert(!target.historyIds.includes(target.matchId));
  const history = target.historyIds.map(id => {
    const row = maps[id];
    assert(row && row.matchId === id);
    return row;
  });
  const result = extract(history, a, b);
  const swapped = extract(history, b, a);
  assert.deepEqual(result.coverage, target.coverage);
  assert.deepEqual(swapped.coverage, {...target.coverage,
    alliesA: target.coverage.alliesB, alliesB: target.coverage.alliesA});
  assert.deepEqual(result.raw, target.expected);
  const reverse = [...swapped.raw, ...swapped.adjusted];
  [...result.raw, ...result.adjusted].forEach((value, i) => {
    const other = reverse[i];
    assert(value !== null && other != null && Math.abs(value + other) <= 1e-12);
  });
  return {matchId: target.matchId, means: result.means, adjusted: result.adjusted};
}

const input: Input = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(DRAFT_HERO_CONTEXT_POLICY.referenceMass, 20);
if (input.mode === 'project') {
  assert.equal(new Set(input.targets.map(t => t.matchId)).size, input.targets.length);
  process.stdout.write(JSON.stringify(input.targets.map(t => project(t, input.history))));
} else {
  assert.equal(input.mode, 'parity');
  const scores = input.models.map(({weights, scales, vectors}) => {
    assert([2, 6].includes(weights.length) && weights.every(Number.isFinite));
    assert(scales.length === weights.length && scales.every(s => s > 0 && Number.isFinite(s)));
    return vectors.map(x => {
      assert(x.length === weights.length && x.every(Number.isFinite));
      return sigmoid(weights.reduce((z, w, j) => z + x[j]! * scales[j]! * w, 0));
    });
  });
  process.stdout.write(JSON.stringify(scores));
}
