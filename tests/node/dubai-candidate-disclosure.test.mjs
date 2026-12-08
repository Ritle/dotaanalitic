import assert from 'node:assert/strict';
import test from 'node:test';
import {advancement} from '../../tools/research/dubai-candidate-disclosure.mjs';

const parent={stage:1,endAt:'2022-03-03T18:00:00Z',opponents:[{id:1},{id:2}]};
const meeting=(id,a,b)=>({id,stage:2,beginAt:'2022-03-04T10:00:00Z',opponents:[{id:a},{id:b}]});
test('one distinct qualifier may appear in several playoff fixtures',()=>{
  const result=advancement(parent,[meeting(11,5,6),meeting(12,2,7),meeting(15,8,2)]);
  assert.equal(result.possibleWinningSides,1);
  assert.deepEqual(result.playoffMeetingIds,['12','15']);
});
test('both or neither of the original opponents in the next stage is inconclusive',()=>{
  assert.throws(()=>advancement(parent,[meeting(11,1,6),meeting(12,8,2)]));
  assert.throws(()=>advancement(parent,[meeting(11,6,7)]));
});
test('earlier games, the same stage, and repeated fixtures cannot establish qualification',()=>{
  const child=meeting(12,3,2);
  assert.throws(()=>advancement(parent,[{...child,beginAt:'2022-03-01T10:00:00Z'}]));
  assert.throws(()=>advancement(parent,[{...child,stage:1}]));
  assert.throws(()=>advancement(parent,[child,child]));
});
