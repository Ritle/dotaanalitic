import assert from 'node:assert/strict';
import test from 'node:test';
import {pairCoverage, summarizePairCoverage} from '../../tools/research/bo3-pair-coverage.mjs';

const players = (...numbers) => numbers.map(n => ({playerId: String(n)}));
const target = {cutoffAtUs: '999', seriesKey: 's:target', mapIds: ['90'], teamA: players(1,2,3,4,5),
  teamB: players(6,7,8,9,10)};
const history = {matchId: '42', seriesKey: 's:earlier', isPro: true, startedAtUs: '250', completedAtUs: '998',
  teamA: target.teamB, teamB: target.teamA};

test('both lineups seen together on opposite historical sides, with a submillisecond cutoff', () => {
  const full = pairCoverage(target, [history]);
  assert.equal(full.teamA.observedPairs, 10);
  assert.equal(full.teamB.exactFiveMaps, 1);
  assert.equal(full.teamA.intensity, 1);
  assert(full.complete);
  assert.equal(full.informative, false);
  const extra = {...history, matchId: '43', teamA: players(11,12,13,14,15)};
  const different = pairCoverage(target, [history, extra]);
  assert(different.informative);
  assert.equal(different.teamA.pairMaps['1:2'], 2);
  const reversed = pairCoverage({...target, teamA: target.teamB.toReversed(), teamB: target.teamA.toReversed()}, [extra, history]);
  assert.deepEqual(different.teamA, reversed.teamB);
  assert.deepEqual(different.teamB, reversed.teamA);
});

test('all ten allied pairs can be observed without a single exact five', () => {
  const maps = target.teamA.map((_, i) => ({...history, matchId: String(i+1),
    teamB: [...target.teamA.filter((_, j) => i !== j), ...players(11)]}));
  const full = pairCoverage(target, maps);
  assert.equal(full.teamA.exactFiveMaps, 0);
  assert.deepEqual(Object.values(full.teamA.pairMaps), Array(10).fill(3));
  assert.equal(full.teamB.exactFiveMaps, 5);
  assert(full.informative);
});

test('players who opposed each other do not gain a shared map', () => {
  const split = {...history, teamA: players(1,2,3,4,6), teamB: players(5,7,8,9,10)};
  const partial = pairCoverage(target, [split]);
  assert.equal(partial.teamA.pairMaps['1:5'], 0);
  assert.equal(partial.teamA.observedPairs, 6);
  assert.equal(partial.complete, false);
  assert.equal(partial.informative, false);
  assert.equal(pairCoverage(target, []).teamB.observedPairs, 0);
});

test('rejects duplicates, target maps, current series and unverified or late history', () => {
  assert.throws(() => pairCoverage(target, [history, history]), /duplicate/);
  for (const override of [{matchId: '90'}, {seriesKey: target.seriesKey}, {isPro: false},
    {completedAtUs: '999'}, {startedAtUs: '998'}, {teamA: target.teamA}]) {
    assert.throws(() => pairCoverage(target, [{...history, ...override}]));
  }
});

test('coverage decision includes comparable Elo rows with missing or equal pair history', () => {
  const complete = pairCoverage(target, [history]);
  const differing = pairCoverage(target, [history, {...history, matchId: '43', teamA: players(11,12,13,14,15)}]);
  const rows = [differing, complete, null].map(coverage => ({coverage}));
  const half = summarizePairCoverage(rows);
  assert.equal(half.played, 3);
  assert.equal(half.ready, 2);
  assert.equal(half.bothComplete, 2);
  assert.equal(half.informative, 1);
  assert(half.meetsHalf);
  assert.equal(summarizePairCoverage([...rows, {coverage: pairCoverage(target, [])}]).meetsHalf, false);
  assert.equal(summarizePairCoverage([]).meetsHalf, false);
});
