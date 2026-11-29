import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveRoute} from '../../tools/research/bo5-four-champion-routes.mjs';

const teams=[{id:1,name:'Alpha'},{id:2,name:'Beta'},{id:3,name:'Gamma'}];
const placement={winner:'Alpha',runnerUp:'Beta'};
function fixture(ids,hour,format=3){
  return {opponents:ids.map(i=>teams[i-1]),stage:123,format,status:'finished',forfeit:false,
    beginAt:new Date(hour*3600000).toISOString(),endAt:new Date((hour+1)*3600000).toISOString()};
}
const final=fixture([2,1],8,5);

test('cross-checks both branches and preserves a lower-bracket champion after a rematch',()=>{
  const r=resolveRoute(placement,final,fixture([1,2],2),fixture([3,1],5));
  assert.deepEqual([r.championRoute,r.upperTeamId,r.lowerTeamId],['lower','2','1']);
});
test('one bound lower finalist determines both routes, including a different champion name',()=>{
  const r=resolveRoute({...placement,winner:'Old Alpha'},final,null,fixture([3,2],5));
  assert.deepEqual([r.championRoute,r.championId,r.identity],['upper','1','other_finalist_than_named_runner_up']);
  assert.equal(resolveRoute(placement,final,fixture([1,2],2),null).championRoute,null);
  assert.equal(resolveRoute(placement,final,null,null).championRoute,null);
});
test('rejects mismatched brackets, identity, timing and forfeits',()=>{
  for(const [upper,lower] of [
    [fixture([1,3],2),fixture([3,1],5)],[null,fixture([1,2],5)],
    [null,fixture([2,3],7)],[null,{...fixture([2,3],5),forfeit:true}],
    [fixture([1,3],4),fixture([2,3],5)]
  ]) assert.throws(()=>resolveRoute(placement,final,upper,lower));
  assert.throws(()=>resolveRoute({winner:'X',runnerUp:'Y'},final,null,fixture([2,3],5)));
});
