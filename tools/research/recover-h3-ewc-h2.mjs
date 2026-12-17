/** Project an additional whole EWC series onto R2. Never emit account IDs or labels. */
import assert from 'node:assert/strict';
import {digest} from './post-draft-dataset.mjs';
import {checkHistory,compute,frozenInputs,historyBuilders,sidesFromReceipt} from './recover-h3-pari-h2.mjs';

let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  assert(input.length < 32768);
}
const {targets,selectedAt,series} = JSON.parse(input);
const base = process.argv[2];
const {h2,ref,frozen,features} = await frozenInputs(base);
const pairs = new Map([
  ['1118668',['8888489297','8888592426']],
  ['1119025',['8890179830','8890268632']],
  ['1119683',['8892836635','8892914077']],
]);
assert(pairs.has(series) && Date.parse(selectedAt) <= Date.now());
assert.deepEqual(targets.map(t => t.matchId),pairs.get(series));
assert(BigInt(targets[0].startedAtUs) < BigInt(targets[1].startedAtUs));
const builders = await historyBuilders(base,h2,selectedAt);
const ids = new Set(targets.map(t => t.matchId));
const sameSeries = r => [JSON.stringify(['opendota',series]),'opendota:'+series].includes(r.seriesKey);
const expected = series === '1118668' ? [] : [targets[1].matchId];
assert.deepEqual(h2.rows.filter(sameSeries).map(r => r.matchId),expected);
assert.deepEqual([...builders.history.values()].filter(sameSeries).map(r => r.matchId),expected);
// For a missing opener, first reproduce the original second map at its own cutoff.
// Then remove the series from both histories and recompute BOTH maps at the opener.
const scoped = expected.length ? builders.excluding(ids) : builders;
const revision = digest(targets);
const rows = {};
for (const t of targets) {
  const sides = sidesFromReceipt(t.players,builders.accounts,t.teamASide);
  if (expected.includes(t.matchId)) {
    const row = frozen.get(t.matchId), feature = features.get(t.matchId).feature;
    assert(row.pairedEligible && row.nominalWindow === 'calibration' && row.teamASide === t.teamASide);
    assert.equal(feature.scenario.cutoffAtUs,t.startedAtUs);
    const sorted = players => [...players].sort((a,b) => Number(a.accountId)-Number(b.accountId));
    assert.deepEqual(sides.map(sorted),[feature.scenario.teamA,feature.scenario.teamB].map(sorted));
    const control = compute(t,sides,selectedAt,builders,revision);
    assert.deepEqual(control.values,h2.featureOrder.map(k => row.inputs[k]));
    assert.deepEqual(control.practice.history.usedMatchIds,feature.history.usedMatchIds);
  } else {
    assert(!frozen.has(t.matchId) && !builders.history.has(t.matchId) && !builders.candidates.has(t.matchId));
  }
  const target = {...t,startedAtUs:targets[0].startedAtUs};
  const {elo,practice,values} = compute(target,sides,selectedAt,scoped,revision);
  const reverse = compute(target,[sides[1],sides[0]],selectedAt,scoped,revision);
  assert(values.every((x,i) => Math.abs(x+reverse.values[i]) <= 1e-12));
  for (const result of [elo,practice]) checkHistory(result.history.usedMatchIds,builders.history,target,series,ids);
  rows[t.matchId] = {teamASide:t.teamASide,cutoffAtUs:target.startedAtUs,minimumPlayerMaps:elo.coverage.minimumPlayerMaps,
    historyMaps:elo.coverage.nRaw,eloHistorySha256:digest(elo.history.usedMatchIds),
    practiceMaps:practice.history.usedMatchIds.length,practiceHistorySha256:digest(practice.history.usedMatchIds),
    zeroObservedPractice:[...practice.teamA,...practice.teamB].filter(p => p.nRaw === 0).length,
    inputs:Object.fromEntries(h2.featureOrder.map((k,i) => [k,values[i]]))};
}
process.stdout.write(JSON.stringify({series,selectedAt,revision,rows,historyAsOf:builders.historyAsOf,
  sources:{h2:ref.sha256,history:builders.historySha256,practiceRuntime:builders.runtimeSha256,manifest:h2.manifestSha256}}));
