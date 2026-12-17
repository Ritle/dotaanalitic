/** Offline 1win replay. Use PC1 R2 as in the other calibration rows. PC2 is a separate control. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createV1FeatureBuilder, V1_FEATURE_POLICY} from '../../packages/prediction/dist/index.js';
import {digest, sha} from './post-draft-dataset.mjs';
import {checkHistory, compute, frozenInputs, historyBuilders, sidesFromReceipt} from './recover-h3-pari-h2.mjs';

const pins = {
  '1127063':'b1088cea08e7f4e56031a05e5630a0b3528a601b9962c1d6f69ca35728d8a77a',
  '1127136':'84478925be8be3eb74572ed901211725f37c69e967ec29e4a312a07ea210bac0'
};
const ids = new Set(['8927374543','8927466440','8927668869','8927786392']);
const [base, directory] = process.argv.slice(2);
let text = '';
for await (const chunk of process.stdin) {
  text += chunk;
  assert(text.length <= 65536);
}
const {selectedAt, expected} = JSON.parse(text);
assert(Date.parse(selectedAt) <= Date.now());
const snapshotAtUs = String(BigInt(Date.parse(selectedAt))*1000n);
const {h2, ref} = await frozenInputs(base);
const local = await historyBuilders(base, h2, selectedAt);
const forbidden = new Set(Object.keys(pins).flatMap(s => ['opendota:' + s,JSON.stringify(['opendota',s])]));
const unrelated = m => !ids.has(m.matchId) && !forbidden.has(m.seriesKey);
assert(h2.rows.every(unrelated) && [...local.history.values()].every(unrelated));
const rows = {};
for (const [sid, hash] of Object.entries(pins)) {
  const raw = await readFile(join(directory, sid + '.json'));
  assert.equal(sha(raw), hash);
  const c = JSON.parse(raw);
  assert(!c.history.syntheticOnly && !c.businessWrites && BigInt(c.history.snapshotAtUs) < BigInt(snapshotAtUs));
  assert.deepEqual(c.targets.map(t => t.matchId), expected[sid].rows.map(r => r.matchId));
  assert.deepEqual(expected[sid].historyPolicy, V1_FEATURE_POLICY);
  const alternate = createV1FeatureBuilder({...c.history, snapshotAtUs});
  const cutoff = String(BigInt(Date.parse(c.availableThrough))*1000n);
  const historyIds = new Set(c.history.maps.map(m => m.matchId));
  assert.equal(historyIds.size, 1791);
  assert.equal(historyIds.size, c.history.maps.length);
  for (const m of c.history.maps) {
    const original = local.history.get(m.matchId);
    assert(original && unrelated(m) && m.isPro === true && BigInt(m.completedAtUs) < BigInt(cutoff));
    for (const key of ['seriesKey','startedAtUs','completedAtUs','payloadSha256','teamAWon']) {
      assert.equal(m[key], original[key], 'R2 source drift');
    }
  }
  for (const [i,t] of c.targets.entries()) {
    const v = expected[sid].rows[i];
    assert(t.seriesId === sid && t.cutoffAt === c.availableThrough && ids.has(t.matchId));
    const sides = sidesFromReceipt(t.members.map(p => [p.accountId,p.heroId]), local.accounts, v.teamASide);
    const target = {matchId:t.matchId,startedAtUs:cutoff,receipt:t.receiptSha256};
    const {elo,practice,values} = compute(target, sides, selectedAt, local, hash);
    const swapped = compute(target, [...sides].reverse(), selectedAt, local, hash);
    assert(values.every((x,k) => Math.abs(x+swapped.values[k]) <= 1e-12));
    for (const result of [elo,practice]) {
      checkHistory(result.history.usedMatchIds, local.history, target, sid, ids);
    }
    assert.deepEqual(new Set(elo.history.usedMatchIds), historyIds);
    const remote = alternate(elo.scenario);
    assert.equal(remote.status, 'ready');
    const used = remote.history.usedMatchIds, omitted = remote.history.excludedMaps;
    assert.equal(used.length, 1772);
    assert.equal(omitted.length, 19);
    assert(omitted.every(r => r.reasons.length && r.reasons.every(x =>
      ['CROSS_ACCOUNT_HISTORY_UNSUPPORTED','SERIES_HAS_INELIGIBLE_HISTORY'].includes(x))));
    assert.deepEqual(new Set([...used,...omitted.map(m => m.matchId)]), historyIds);
    assert.equal(digest(used), v.provenance.eloHistoryIdsSha256);
    assert.equal(remote.coverage.minimumPlayerMaps, v.provenance.minimumPlayerMaps);
    assert.equal(remote.coverage.minimumPlayerMaps, elo.coverage.minimumPlayerMaps);
    assert.equal(remote.coverage.playersMeetingMinimum, 10);
    assert.equal(elo.coverage.playersMeetingMinimum, 10);
    const remoteLogit = Math.log(10)*remote.features.eloDifference/V1_FEATURE_POLICY.scale;
    assert(Math.abs(remoteLogit-v.h2.eloLogit) <= 1e-12);
    assert(Math.abs(practice.feature-v.h2.observedHeroPracticeLog90Delta) <= 1e-12);
    const remoteSet = new Set(used);
    assert(practice.history.usedMatchIds.every(id => remoteSet.has(id)));
    for (const side of ['A','B']) {
      assert.deepEqual(remote['team'+side].map(p => p.rating), v.h2ReplayBasis['ratings'+side]);
      assert.deepEqual(practice['team'+side].map(p => p.nRaw), v.h2ReplayBasis['observedMapsOnHero'+side]);
    }
    rows[t.matchId] = {coverage:elo.coverage, eloHistorySha256:digest(elo.history.usedMatchIds),
      practiceMaps:practice.history.usedMatchIds.length, practiceHistorySha256:digest(practice.history.usedMatchIds),
      pc2Control:{coverage:remote.coverage, eloHistorySha256:digest(used), omittedMaps:omitted.length,
        eloLogit:remoteLogit, crossAccountMaps:omitted.filter(m => m.reasons.includes('CROSS_ACCOUNT_HISTORY_UNSUPPORTED')).length,
        omittedIdsSha256:digest(omitted.map(m => m.matchId).sort()), eloLogitDelta:remoteLogit-values[0]},
      inputs:Object.fromEntries(h2.featureOrder.map((k,j) => [k,values[j]]))};
  }
}
assert.deepEqual(new Set(Object.keys(rows)),ids);
console.log(JSON.stringify({frozenSha256:ref.sha256,historySha256:local.historySha256,
  practiceRuntimeSha256:local.runtimeSha256,rows}));
