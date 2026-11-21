import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {developmentIds} from '../../tools/research/bo3-reviewed-inventory.mjs';
import {reviewSeriesRegistration} from '../../tools/research/review-series-registration.mjs';

const a={edition:'1',seriesId:'12',included:true,mapIds:['101','102'],pandaScoreMeetingId:'15'};
const b={edition:'2',seriesId:'15',included:false,mapIds:['103']};
const evidence={rows:[a],excluded:[b],denominator:2};

test('retains single-map exclusions and keeps equal provider numbers distinct',()=>{
  assert.deepEqual(developmentIds(evidence,[a,b]),{mapIds:['101','102','103'],
    seriesKeys:['["opendota","12"]','["opendota","15"]','["pandascore","15"]']});
});
test('requires the entire registered denominator, including previously skipped rows',()=>{
  assert.throws(()=>developmentIds(evidence,[a]));
  assert.throws(()=>developmentIds(evidence,[a,{...b,included:true}]));
  assert.throws(()=>developmentIds(evidence,[a,{...b,edition:a.edition}]));
});
test('rejects duplicate native map or meeting IDs',()=>{
  assert.throws(()=>developmentIds(evidence,[a,{...b,mapIds:['102']}]));
  assert.throws(()=>developmentIds(evidence,[a,{...b,pandaScoreMeetingId:'15'}]));
});

test('ESL registration reads the frozen inventory and keeps both reviewed meetings excluded',async()=>{
  const json=async path=>JSON.parse(await readFile(new URL('../../'+path,import.meta.url)));
  const plan=await json('tools/research/series-bo3-esl-capacity-2026-11-22.json');
  const frozen=await json(plan.exposure.inventory.path);
  const policy=await json('tools/research/series-validation-policy.json');
  const review=await reviewSeriesRegistration(plan,policy,frozen.capturedAt);
  assert.equal(review.exposure.knownMapCount,frozen.mapIds.length);
  assert.equal(review.exposure.knownSeriesCount,frozen.seriesKeys.length);
  for(const key of ['["opendota","1167468"]','["pandascore","1126260"]']) assert(frozen.seriesKeys.includes(key));
  assert.equal(review.scopeReady,false);
  assert.equal(review.collectionAllowed,false);
});
