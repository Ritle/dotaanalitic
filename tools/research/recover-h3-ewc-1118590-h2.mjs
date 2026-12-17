/** Conditional replay with the fixed eight-map supplement. No labels or identities in stdout. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/index.js';
import {digest, sha} from './post-draft-dataset.mjs';
import {checkHistory, compute, frozenInputs, historyBuilders, sidesFromReceipt} from './recover-h3-pari-h2.mjs';

const [base, verified] = process.argv.slice(2);
const bytes = await readFile(verified);
assert.equal(sha(bytes), 'a034f903014be6959a5119f0205b5947846742c693dc370f1b84566d6e3ddd41');
const {at, maps, heroes} = JSON.parse(bytes);
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  assert(input.length < 32768);
}
const {targets, selectedAt, series = '1118590'} = JSON.parse(input);
// The two reviewed EWC series share players in the same eight-map supplement.
// Each replay has its own cutoff and an independently pinned PC2 history control.
assert(['1118590','1119295'].includes(series));
const later = series === '1119295';
const ids = later ? ['8891325877','8891438996'] : ['8888173515','8888279558'];
const excluded = new Set(ids);
assert.deepEqual(targets.map(t => t.matchId), ids);
assert(Date.parse(at) <= Date.parse(selectedAt) && Date.parse(selectedAt) <= Date.now());
const cutoffAtUs = later ? '1783770895000000' : '1783598788000000';
assert(targets[0].startedAtUs === cutoffAtUs && BigInt(targets[1].startedAtUs) > BigInt(cutoffAtUs));
const {h2, ref, frozen} = await frozenInputs(base);
const builders = await historyBuilders(base, h2, selectedAt);
const sameSeries = r => ['opendota:' + series, JSON.stringify(['opendota',series])].includes(r.seriesKey);
assert.deepEqual(h2.rows.filter(sameSeries).map(r => r.matchId).sort(), ids);
assert.deepEqual([...builders.history.values()].filter(sameSeries).map(r => r.matchId).sort(), ids);
const practice = maps.map(m => {
  assert(m.isPro && !sameSeries(m) && BigInt(m.completedAtUs) < BigInt(cutoffAtUs));
  const players = heroes[m.matchId].map(({accountId, playerId, heroId}) => ({accountId, playerId, heroId}));
  assert.deepEqual(players.map(({playerId, accountId}) => ({playerId, accountId})), [...m.teamA,...m.teamB]);
  for (const p of players) assert.deepEqual(builders.accounts.get(p.accountId), new Set([p.playerId]));
  return {matchId:m.matchId, startedAtUs:m.startedAtUs, completedAtUs:m.completedAtUs, fetchedAtUs:m.fetchedAtUs,
    knownAtUs:null, isPro:true, receiptSha256:m.payloadSha256, canonicalPatchId:null, players};
});
const before = builders.excluding(excluded), after = builders.excluding(excluded, {maps,practice});
const pc2Bytes = await readFile(process.argv[4]);
assert.equal(sha(pc2Bytes), later ? 'b1088cea08e7f4e56031a05e5630a0b3528a601b9962c1d6f69ca35728d8a77a'
  : '2f8f50f62f1c367899fe9c7834aef3f42738582fa2703bcfe011d5ada2a6bc18');
const pc2 = JSON.parse(pc2Bytes).history;
assert.deepEqual(pc2.maps.filter(sameSeries).map(m => m.matchId).sort(), ids);
pc2.maps = pc2.maps.filter(m => !excluded.has(m.matchId) && (!later || BigInt(m.completedAtUs) < BigInt(cutoffAtUs)));
if (later) {
  for (const m of pc2.maps) {
    const original = before.history.get(m.matchId);
    for (const key of ['seriesKey','startedAtUs','completedAtUs','payloadSha256','teamAWon']) {
      assert.equal(m[key],original[key],'PC2 history differs from R2');
    }
  }
  pc2.sourceFingerprint = digest({base:pc2.sourceFingerprint, excluded:ids, cutoffAtUs});
}
const snapshotAtUs = String(BigInt(Date.parse(selectedAt))*1000n);
assert(BigInt(snapshotAtUs) > BigInt(pc2.snapshotAtUs));
const remote = createV1FeatureBuilder({...pc2, snapshotAtUs});
const remoteExtended = createV1FeatureBuilder({...pc2, snapshotAtUs,
  sourceFingerprint:digest({base:pc2.sourceFingerprint, excluded:ids, supplement:sha(bytes)}), maps:[...pc2.maps,...maps]});
const revision = digest(targets), rows = {};
for (const t of targets) {
  const row = frozen.get(t.matchId), local = builders.candidates.get(t.matchId);
  assert(!row.pairedEligible && row.nominalWindow === 'calibration' && row.reasons.includes('INSUFFICIENT_PLAYER_HISTORY'));
  assert.equal(local.startedAtUs, t.startedAtUs);
  assert.deepEqual([local.radiantTeamId, local.direTeamId], t.teams);
  const target = {...t, startedAtUs:cutoffAtUs};
  const sides = sidesFromReceipt(t.players, builders.accounts, t.teamASide);
  const members = side => side.map(({accountId,playerId}) => ({accountId,playerId}));
  const control = before.elo({schemaVersion:1, targetMatchId:t.matchId, cutoffAtUs,
    teamA:members(sides[0]), teamB:members(sides[1]), lineup:{basis:'actual_lineup_reconstructed',
      source:'opendota-sha256:' + t.receipt, selectedAtUs:String(BigInt(Date.parse(selectedAt))*1000n), revision}});
  assert.deepEqual(control.reasons, ['INSUFFICIENT_PLAYER_HISTORY']);
  const alternate = remote(control.scenario);
  const a = control.history.usedMatchIds, b = alternate.history.usedMatchIds;
  assert.equal(a.length, later ? 1666 : 1631);
  assert.equal(b.length, later ? 1649 : 1614);
  assert.equal(digest(b), later ? '2c3691cbb123ab81904dc7e6dc62e15e43251da45725bdea104250d3e42797a6'
    : '8ddd87d26a3ab9b1ad9d6705dde27bf383baa3c21da484b5cd020b67be12992d');
  assert.deepEqual(alternate.reasons, control.reasons);
  const omitted = alternate.history.excludedMaps;
  assert(omitted.every(r => r.reasons.every(x =>
    ['CROSS_ACCOUNT_HISTORY_UNSUPPORTED','SERIES_HAS_INELIGIBLE_HISTORY'].includes(x))));
  assert.deepEqual(new Set([...b,...omitted.map(m => m.matchId)]), new Set(a));
  const sensitivity = remoteExtended(control.scenario);
  assert.equal(sensitivity.status, 'ready');
  assert.deepEqual(new Set(sensitivity.history.usedMatchIds), new Set([...b,...maps.map(m => m.matchId)]));
  const {elo, practice:hero, values} = compute(target, sides, selectedAt, after, revision);
  const reverse = compute(target, [...sides].reverse(), selectedAt, after, revision);
  assert(values.every((x,i) => Math.abs(x+reverse.values[i]) <= 1e-12));
  for (const r of [elo, hero]) {
    checkHistory(r.history.usedMatchIds, after.history, target, series, excluded);
  }
  assert.deepEqual(new Set(elo.history.usedMatchIds),
    new Set([...control.history.usedMatchIds, ...maps.map(m => m.matchId)]));
  const players = [...elo.teamA, ...elo.teamB];
  assert.equal(sensitivity.coverage.minimumPlayerMaps, elo.coverage.minimumPlayerMaps);
  const deficits = [...control.teamA,...control.teamB].filter(p => p.maps < 5).map(p => ({
    slot:t.slots[t.players.findIndex(([id]) => id === p.accountId)],
    before:p.maps, after:players.find(v => v.accountId === p.accountId).maps
  })).sort((a,b) => a.slot-b.slot);
  assert.deepEqual(deficits.map(p => p.before), later ? [2,2] : [0,0,4]);
  assert(deficits.every(p => Number.isInteger(p.slot) && p.after === p.before + 8));
  rows[t.matchId] = {deficits, before:control.coverage, after:elo.coverage,
    pc2Control:{before:alternate.coverage, after:sensitivity.coverage, omittedMaps:omitted.length,
      excludedSha256:digest(omitted), eloDifferenceDelta:sensitivity.features.eloDifference-elo.features.eloDifference},
    eloHistorySha256:digest(elo.history.usedMatchIds), practiceHistorySha256:digest(hero.history.usedMatchIds),
    practiceMaps:hero.history.usedMatchIds.length,
    zeroObservedPractice:[...hero.teamA,...hero.teamB].filter(p => p.nRaw === 0).length,
    inputs:Object.fromEntries(h2.featureOrder.map((k,i) => [k,values[i]]))};
}
console.log(JSON.stringify({frozenSha256:ref.sha256, rows}));
