import assert from 'node:assert/strict';
import {test} from 'node:test';
import {discoverPlayoffNode} from './dl30-playoff-bracket-binding.mjs';

test('a rematch with an unknown clock blocks discovery; touching intervals are disjoint',()=>{
  const sides=['134536','128329'];
  const game={position:1,begin_at:'2024-12-09T10:00:00Z',end_at:'2024-12-09T10:40:00Z'};
  const node={teams:['8261500','10182357'],start:game.begin_at,seriesId:'71',complete:true,matches:[{duration:2400}]};
  const other={...node,seriesId:'72',complete:false,start:null};
  const choose=(...nodes)=>discoverPlayoffNode({nodes},sides,game);
  assert.equal(choose(other,node).reason,'AMBIGUOUS_SERIES');
  assert.deepEqual(choose({...other,start:game.end_at},node),{node});
  assert.deepEqual(choose(node,{...other,start:'2024-12-09T09:20:00Z'}),{node});
  assert.equal(choose(node,{...node,start:game.end_at}).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
});
