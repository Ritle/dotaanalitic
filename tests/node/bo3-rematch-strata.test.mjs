import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bandOf,compareStrata} from '../../tools/research/bo3-rematch-strata.mjs';

test('boundaries are inclusive below and symmetric across sides',()=>{
  for (const [p,band] of [[.59,50],[.6,60],[.4,60],[.3,70],[.2,80],[.9,90],[0,90],[1,90]]) {
    assert.equal(bandOf(p),band);
  }
  assert.throws(()=>bandOf(NaN));
});
const row=(id,covered,winner,league='1',control=.65)=>({id,league,control,winner,prior:covered?['10']:[]});
test('both groups use the covered distribution and only cells present on both sides',()=>{
  const rows=[row('a',true,'A'),row('b',true,'B'),row('c',false,'A'),
    row('d',true,'A','2'),row('e',false,'B','2'),row('f',false,'B','2'),
    row('g',false,'A','2',.85),row('h',true,'B','3')];
  const {raw,standardized,byLeague}=compareStrata(rows);
  assert.deepEqual([raw.covered.n,raw.other.n],[4,4]);
  assert.deepEqual([standardized.commonCells,standardized.coveredN,standardized.otherN],[2,3,3]);
  assert.equal(standardized.values.accuracy.other,2/3);
  assert.equal(standardized.values.accuracy.covered,2/3);
  assert.equal(byLeague['3'].values.brier.difference,null);
  assert.throws(()=>compareStrata([...rows,rows[0]]));
});
