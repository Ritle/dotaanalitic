import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { commonOpponents, summarize } from './bo3-common-opponent-coverage.mjs';
import { scoreCommonOpponents } from './bo3-common-opponent-adjustment.mjs';
import { compareAdjustment } from './bo3-rematch-adjustment.mjs';
import { completeSeries } from './series-five-history.mjs';
import { pinned, sha } from './bo3-premier-details.mjs';

const [output, ...extra] = process.argv.slice(2);
assert(output && !extra.length, 'Expected one new output path');
const inputs = {
  history: ['.tools/s3-09-series-five-history.json', 'd303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f'],
  panel: ['.tools/s309-bo3-four-rematch-adjustment-r1.json', 'e5d20ddae4a575ce64e02ed2234c4789e70dc95bbe1333a0ed77dc2325e893b7']
};
const [history, panel] = await Promise.all(Object.values(inputs).map(pin => pinned(...pin)));
const { early, pilot, queue } = panel.inputs;
const [first, second, last] = await Promise.all([early, pilot, queue].map(pin => pinned(...pin)));
const targets = panel.rows.map(({ id, league, cutoff, keys }) => ({ id, league, cutoff, keys }));
const excluded = new Set(targets.map(row => row.league));
const latest = targets.reduce((a, t) => BigInt(t.cutoff) > a ? BigInt(t.cutoff) : a, 0n);
const eligible = series => !excluded.has(series.league) && BigInt(series.end) < latest;
const original = history.accepted.filter(eligible);
const byId = new Map(original.map(series => [series.id, series]));
const proofs = [
  ...first.rows.map(r => ({ ...r.series, series: r.series.id, maps: r.proofs })),
  ...second.rows.filter(r => r.countsInHistory),
  ...last.rows.filter(r => r.status === 'confirmed' && r.countsInHistory)
];
for (const proof of proofs) {
  const native = { id: proof.series, league: proof.league, teams: proof.teams,
    start: BigInt(proof.maps[0].start) / 1000000n, maps: proof.maps.map(m => m.id) };
  const series = completeSeries(native, proof.bestOf, proof.maps);
  assert(series && series.keys.every(Boolean));
  assert.equal(series.end, proof.end);
  assert.equal(series.winner, proof.winner);
  assert(eligible(series));
  if (byId.has(series.id)) assert.deepEqual(byId.get(series.id), series);
  byId.set(series.id, series);
}
const archive = [...byId.values()];
const coveredTargets = targets.map(target => ({
  ...target, commonOpponents: commonOpponents(target, archive, excluded)
}));
const baselineById = new Map(panel.rows.map(r => [r.id, r]));
const rows = coveredTargets.map(target => {
  const { control, winner } = baselineById.get(target.id);
  return { ...target, ...scoreCommonOpponents(target, byId, control), control, winner };
});
function metrics(group) {
  return { coverage: summarize(group), all: compareAdjustment(group),
    covered: compareAdjustment(group.filter(r => r.opponents.length)),
    changedFavorites: group.filter(r => Math.sign(r.control - 0.5) !== Math.sign(r.adjusted - 0.5)).map(r => r.id) };
}
const editions = Object.fromEntries([...Map.groupBy(rows, r => r.league)].map(([id, group]) => [id, metrics(group)]));
const ordered = rows.toSorted((a, b) => Number(BigInt(a.cutoff) - BigInt(b.cutoff)) || a.id.localeCompare(b.id));
const pairs = Map.groupBy(ordered, row => row.keys.toSorted().join('|'));
const firstOfEachPair = metrics([...pairs.values()].map(group => group[0]));
const overall = metrics(rows);
assert.deepEqual(overall.all.control, panel.overall.all.control);
const improvedEditions = Object.values(editions).filter(e => e.all.bothLower).length;
const report = { format: 'bo3-common-opponent-2025-v1', protocolCommit: '9a242ce', purpose: 'development_only',
  independent: false, deployable: false, availability: panel.availability, inputs: { ...inputs, early, pilot, queue },
  excludedEditions: [...excluded], latestTargetCutoff: String(latest), eligibleOriginalSeries: original.length,
  eligibleWithRematchArchives: archive.length, overall, editions, firstOfEachPair, improvedEditions,
  passedDevelopmentCriterion: overall.all.bothLower && overall.covered.bothLower && improvedEditions >= 3, rows };
const body = JSON.stringify(report, null, 2) + '\n';
await writeFile(output, body, { flag: 'wx' });
console.log(sha(body), JSON.stringify({ overall, editions, firstOfEachPair, improvedEditions }));
