/** Offline TI review. Preserve nulls on incomplete controls, unlike complete training tables. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {canonicalContextJson} from '../../packages/db/dist/temporal.js';
import {DRAFT_HERO_CONTEXT_POLICY, summarizeDraftHeroHistory} from './draft-hero-context-feature.mts';

type HistoricalMap = Parameters<typeof summarizeDraftHeroHistory>[0][number];
type Request = {
  snapshots: {value: unknown; sha256: string}[];
  history: Record<string, HistoricalMap>;
  cases: {matchId: string; historyIds: string[]; a: number[]; b: number[]}[];
};

const {snapshots, history, cases}: Request = JSON.parse(readFileSync(0, 'utf8'));
for (const {value, sha256} of snapshots) {
  assert.equal(createHash('sha256').update(canonicalContextJson(value)).digest('hex'), sha256);
}
const order = DRAFT_HERO_CONTEXT_POLICY.featureOrder;
const targets = new Set(cases.map(row => row.matchId));
assert(Object.keys(history).every(id => !targets.has(id)));
const rows = cases.map(({matchId, historyIds, a, b}) => {
  assert(a.length === 5 && b.length === 5 && new Set([...a, ...b]).size === 10);
  assert(new Set(historyIds).size === historyIds.length);
  const maps = historyIds.map(id => {
    assert.equal(history[id]?.matchId, id);
    return history[id];
  });
  const {features, coverage} = summarizeDraftHeroHistory(maps, a, b);
  const inputs = order.map(k => features[k]);
  assert(inputs.every(value => value === null || Number.isFinite(value)));
  return {matchId, inputs, coverage};
});
process.stdout.write(JSON.stringify({order, rows}));
