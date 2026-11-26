import assert from 'node:assert/strict';
import test from 'node:test';
import {compareLineups, passesDevelopmentRule, summarizeComparison} from '../../tools/research/bo3-pair-comparison.mjs';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';

const coverage = (a,b,complete=true) => ({complete, teamA: {intensity: a}, teamB: {intensity: b}});

test('registered coefficient shifts Elo before the link and reverses with teams', () => {
  const forward = compareLineups(-12, coverage(3,1));
  const reverse = compareLineups(12, coverage(1,3));
  assert.equal(forward.adjustment, 20);
  assert.equal(forward.baseline, eloLink(-12));
  assert.equal(forward.candidate, eloLink(8));
  assert.equal(reverse.adjustment, -20);
  assert(Math.abs(forward.candidate + reverse.candidate - 1) < 1e-15);
});

test('fallback preserves exact baseline even when two partly observed lineups differ', () => {
  const partial = compareLineups(17, coverage(0,9,false));
  assert.equal(partial.applied, false);
  assert.equal(partial.baseline, partial.candidate);
  assert.equal(compareLineups(0,coverage(2,2)).candidate, 0.5);
});

test('compares identical denominators including fallback and accounts for ties', () => {
  const rows = [
    {seriesId:'1', teamAWon:true, ...compareLineups(-12,coverage(3,1))},
    {seriesId:'2', teamAWon:false, ...compareLineups(0,coverage(0,0,false))},
    {seriesId:'3', candidate:null, baseline:null}
  ];
  const summary = summarizeComparison(rows);
  assert.deepEqual(summary.changedSeries, ['1']);
  assert.equal(summary.scored, 2);
  assert.equal(summary.adjusted, 1);
  assert.equal(summary.baseline.n, summary.candidate.n);
  assert.equal(summary.candidate.ties, 1);
  assert.equal(summary.candidate.correct, 1);
  assert(summary.bothImproved);
  assert.equal(summarizeComparison([]).bothImproved, false);
  assert.equal(summarizeComparison([rows[1]]).bothImproved, false);
});

test('both losses must improve pooled and on at least two of the three editions', () => {
  const good = {bothImproved:true}, bad = {bothImproved:false};
  assert(passesDevelopmentRule(good,{a:good,b:bad,c:good}));
  assert.equal(passesDevelopmentRule(bad,{a:good,b:good,c:good}),false);
  assert.equal(passesDevelopmentRule(good,{a:bad,b:bad,c:good}),false);
  const mixed = summarizeComparison([
    {seriesId:'1', baseline:.6,candidate:.1,teamAWon:true},
    {seriesId:'2', baseline:.05,candidate:.8,teamAWon:true},
    {seriesId:'3', baseline:.95,candidate:.45,teamAWon:true}
  ]);
  assert(mixed.candidate.logLoss < mixed.baseline.logLoss);
  assert(mixed.candidate.brier > mixed.baseline.brier);
  assert.equal(mixed.bothImproved,false);
});
