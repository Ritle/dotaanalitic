import assert from 'node:assert/strict';
import test from 'node:test';
import {completeHistory} from '../../tools/research/epic-2020-history.mjs';

const map={series_type:1,lobby_type:1,has_result:true,tier:'professional',leagueid:101,start_time:1590000000};
const group=(type,n)=>Array.from({length:n},()=>({...map,series_type:type}));

test('only explicit BO3/BO5 groups with a plausible completed map count qualify',()=>{
  for (const [type,n] of [[1,2],[1,3],[2,3],[2,4],[2,5]]) assert(completeHistory(group(type,n)));
  for (const [type,n] of [[1,1],[1,4],[2,2],[2,6],[0,1],[null,1],['1',2]]) assert(!completeHistory(group(type,n)));
  assert(!completeHistory([]));
});

test('one unsuitable sibling invalidates the history group',()=>{
  for (const change of [{tier:'amateur'},{lobby_type:0},{has_result:false},{start_time:1},
    {leagueid:12548},{series_type:2}]) assert(!completeHistory([map,{...map,...change}]));
});
