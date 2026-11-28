import assert from 'node:assert/strict';
import test from 'node:test';
import {comparePolicies} from '../../tools/research/bo3-recent-form.mjs';

const picks = (eloFavorite,playerFavorite,fiveFavorite)=>({eloFavorite,playerFavorite,fiveFavorite});
const row = (seriesId,baseline,conditional)=>({seriesId,winner:'A',baseline,conditional});

test('keeps new Elo coverage out of the original cohort and reports missing form separately',()=>{
  const result=comparePolicies([
    row('1',picks('B','A',null),picks('A','B','B')),
    row('2',picks('A','B','A'),picks('A','A','B')),
    row('3',null,picks('A','A','A')),
    row('4',null,null)
  ]);
  assert.equal(result.played,4);
  assert.equal(result.primary.n,2);
  assert.equal(result.conditionalSameSeries.n,2);
  assert.equal(result.additionalOnly.n,1);
  assert.equal(result.primary.shared.n,1);
  assert.equal(result.conditionalSameSeries.shared.n,2);
  assert.equal(result.sharedAcrossPolicies.n,1);
  assert.equal(result.sharedAcrossPolicies.conditional.fiveFavorite.correct,0);
  assert.deepEqual(result.primary.comparisons.playerFavorite.changed,['1','2']);
  assert.equal(result.primary.comparisons.playerFavorite.fixed,1);
  assert.equal(result.primary.comparisons.playerFavorite.introduced,1);
});

test('preserves ties, empty denominators and refuses silent loss of a primary series',()=>{
  const result=comparePolicies([row('1',picks('B','tie',null),picks('A','B','tie'))]);
  assert.equal(result.primary.all.playerFavorite.ties,1);
  assert.equal(result.primary.shared.n,0);
  assert.equal(result.sharedAcrossPolicies.baseline.eloFavorite.accuracy,null);
  assert.equal(result.additionalOnly.n,0);
  assert.throws(()=>comparePolicies([row('1',picks('A','B','A'),null)]),/lost primary/);
});
