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
const {h2,ref,frozen} = await frozenInputs(base);
assert(series === '1118668' && Date.parse(selectedAt) <= Date.now());
assert.deepEqual(targets.map(t => t.matchId),['8888489297','8888592426']);
assert(BigInt(targets[0].startedAtUs) < BigInt(targets[1].startedAtUs));
const builders = await historyBuilders(base,h2,selectedAt);
const ids = new Set(targets.map(t => t.matchId));
assert(!h2.rows.some(r => r.seriesKey === JSON.stringify(['opendota',series])));
const revision = digest(targets);
const rows = {};
for (const t of targets) {
  assert(!frozen.has(t.matchId) && !builders.history.has(t.matchId) && !builders.candidates.has(t.matchId));
  const sides = sidesFromReceipt(t.players,builders.accounts,t.teamASide);
  const target = {...t,startedAtUs:targets[0].startedAtUs};
  const {elo,practice,values} = compute(target,sides,selectedAt,builders,revision);
  const reverse = compute(target,[sides[1],sides[0]],selectedAt,builders,revision);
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
