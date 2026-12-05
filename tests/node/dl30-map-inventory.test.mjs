import assert from 'node:assert/strict';
import test from 'node:test';
import {projectInventory} from '../../tools/research/sync-dl30-map-inventory.mjs';

const series={teams:['10331139','10251974'],complete:true,matches:[{id:'100'},{id:'101'}]};
const index=nodes=>({format:'dl30-valve-results-index-v1',graph:{sha256:'a'.repeat(64),fetchedAt:'2026-01-01T00:00:00Z'},nodes});
test('only completed games enter both teams’ coverage and no outcomes are projected',()=>{
  assert.deepEqual(projectInventory(index([series,{complete:false}])),[
    {team:'139547',map:'100'},{team:'137417',map:'100'},
    {team:'139547',map:'101'},{team:'137417',map:'101'}]);
});
test('ambiguous membership and unknown organizations are rejected',()=>{
  assert.throws(()=>projectInventory(index([series,series])),/duplicate_map/);
  assert.throws(()=>projectInventory(index([{...series,teams:['0','10251974']}])));
});
