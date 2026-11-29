import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sensitivity} from '../../tools/research/bo3-pair-sensitivity.mjs';

const pair=['1/2/3/4/5','6/7/8/9/10'];
const other=['11/12/13/14/15','16/17/18/19/20'];
const third=['21/22/23/24/25','26/27/28/29/30'];
function row(id,keys,covered,winner,league='a') {
  return {id,keys,prior:covered?['prior']:[],winner,league,control:.65};
}
test('repeated lineup pairs share unit mass with reversed slots or team order',()=>{
  const rows=[row('1',pair,true,'A'),row('2',['10/9/8/7/6',pair[0]],true,'A'),
    row('3',other,true,'B'),row('4',third,false,'B')];
  const result=sensitivity(rows);
  assert.equal(result.full.pairs,3);
  assert.equal(result.full.equalPair.accuracy.covered,.5);
  assert.equal(result.full.standardized.accuracy.other,0);
  assert.equal(result.omitted.length,3);
  const removed=result.omitted.find(o=>o.excluded.includes('1'));
  assert.deepEqual(removed.excluded,['1','2']);
  assert.equal(removed.result.standardized.accuracy.covered,0);
  assert.equal(result.omitted.find(o=>o.excluded.includes('4')).result.standardized.brier.difference,null);
});

test('dropping a pair removes unsupported cells before counting remaining repeats',()=>{
  const rows=[row('1',pair,true,'A'),row('2',pair,true,'B','b'),
    row('3',third,false,'A'),row('4',other,false,'B','b')];
  const {full,omitted}=sensitivity(rows);
  assert.equal(full.standardized.accuracy.covered,.5);
  const drop=omitted.find(o=>o.excluded.includes('4')).result;
  assert.deepEqual([drop.commonCells,drop.covered,drop.other,drop.pairs],[1,1,1,2]);
  assert.equal(drop.standardized.accuracy.covered,1);
  assert.throws(()=>sensitivity([rows[0],rows[0]]));
  assert.throws(()=>sensitivity([row('1',[pair[0],pair[0]],true,'A')]));
});
