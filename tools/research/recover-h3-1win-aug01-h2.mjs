/** Read-only BO2 reconstruction against the frozen R2 history. No prediction or target label. */
import assert from 'node:assert/strict';
import {digest} from './post-draft-dataset.mjs';
import {checkHistory, compute, frozenInputs, historyBuilders, sidesFromReceipt} from './recover-h3-pari-h2.mjs';

const [base] = process.argv.slice(2);
let text = '';
for await (const chunk of process.stdin) {
  text += chunk;
  assert(text.length <= 16384);
}
const {selectedAt, targets} = JSON.parse(text);
assert(Date.parse(selectedAt) <= Date.now());
const series = '1126597', cutoff = '1785613575000000';
const ids = new Set(['8924695153','8924770688']);
assert.deepEqual(targets.map(t => t.matchId), [...ids]);
assert.equal(targets[0].startedAtUs, cutoff);
assert(BigInt(targets[1].startedAtUs) > BigInt(cutoff));
const {ref, h2} = await frozenInputs(base);
const local = await historyBuilders(base, h2, selectedAt);
const keys = new Set(['opendota:' + series, JSON.stringify(['opendota',series])]);
const outside = row => !ids.has(row.matchId) && !keys.has(row.seriesKey);
assert(h2.rows.every(outside) && [...local.history.values()].every(outside));
const rows = {};
for (const t of targets) {
  assert.deepEqual(t.members.map(p => p.slot), [0,1,2,3,4,128,129,130,131,132]);
  assert(t.seriesId === series && /^[a-f0-9]{64}$/.test(t.receipt));
  const sides = sidesFromReceipt(t.members.map(p => [p.accountId, p.heroId]), local.accounts, t.teamASide);
  // The R2 feature builder takes the history cutoff in startedAtUs. Retain the actual times separately.
  const scenario = {matchId:t.matchId, startedAtUs:cutoff, receipt:t.receipt};
  const revision = digest(t);
  const {elo, practice, values} = compute(scenario, sides, selectedAt, local, revision);
  const reverse = compute(scenario, [...sides].reverse(), selectedAt, local, revision);
  assert(values.every((v,i) => Math.abs(v + reverse.values[i]) <= 1e-12));
  for (const result of [elo, practice]) {
    checkHistory(result.history.usedMatchIds, local.history, scenario, series, ids);
  }
  assert.equal(elo.coverage.playersMeetingMinimum, 10);
  const history = new Set(elo.history.usedMatchIds);
  assert(practice.history.usedMatchIds.every(id => history.has(id)));
  rows[t.matchId] = {
    teamASide:t.teamASide, receiptSha256:t.receipt, startedAtUs:t.startedAtUs, coverage:elo.coverage,
    eloHistorySha256:digest(elo.history.usedMatchIds),
    practiceMaps:practice.history.usedMatchIds.length,
    practiceHistorySha256:digest(practice.history.usedMatchIds),
    inputs:Object.fromEntries(h2.featureOrder.map((name,i) => [name, values[i]]))
  };
}
const [first, second] = targets.map(t => rows[t.matchId]);
assert.equal(first.eloHistorySha256, second.eloHistorySha256);
assert.equal(first.inputs.eloLogit, second.inputs.eloLogit);
console.log(JSON.stringify({frozenSha256:ref.sha256, historySha256:local.historySha256,
  practiceRuntimeSha256:local.runtimeSha256, cutoffAtUs:cutoff, rows}));
