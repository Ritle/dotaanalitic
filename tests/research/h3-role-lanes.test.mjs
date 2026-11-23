import assert from 'node:assert/strict';
import test from 'node:test';
import {bindSlots,minute10,summarizeMap} from '../../tools/research/audit-h3-role-lanes.mjs';

const slots = [0,1,2,3,4,128,129,130,131,132];
const receipt = slots.map((s,i) => ({player_slot:s,account_id:i+100,hero_id:i+1}));
const canonical = receipt.map((r,i) => ({player_slot:r.player_slot,hero_id:r.hero_id,player_id:String(i+1)}));
const draft = {players:canonical,receiptPlayers:receipt};

test('joins player, account and hero by native slot on either side', () => {
  const reversed = [...receipt].reverse();
  assert.deepEqual(bindSlots(draft,reversed).map(p => p.slot),slots);
  for (const [key,value] of [['player_slot',0],['hero_id',4],['account_id',101]]) {
    const conflicting = receipt.map((r,i) => i===7 ? {...r,[key]:value} : r);
    assert.throws(() => bindSlots(draft,conflicting));
  }
});
test('rejects duplicate canonical identities and anonymous accounts', () => {
  assert.throws(() => bindSlots({...draft,players:canonical.map(p => ({...p,player_id:'1'}))},receipt));
  const anon = receipt.map((p,i) => i===1 ? {...p,account_id:null} : p);
  assert.throws(() => bindSlots({...draft,receiptPlayers:anon},anon));
});
test('requires matching time axes and one exact observation at ten minutes', () => {
  const p = {times:[540,600,660],gold_t:[0,0,10],xp_t:[1,2,3]};
  assert.equal(minute10(p),true);
  for (const update of [{times:[540,601,660]},{times:[600,600,660]},{gold_t:[1]},{xp_t:[1,null,3]}])
    assert.equal(minute10({...p,...update}),false);
});
test('keeps provider positions, actual lanes and local 2-1-2 inference separate', () => {
  const members = bindSlots(draft,receipt).map((p,i) => ({...p,laneRole:[1,2,3,3,1][i%5],
    gpm:[600,650,500,300,250][i%5],physicalLane:null,estimated:null,minute10:false}));
  assert.equal(summarizeMap({members,rawPath:null}).laneGpmPositions,true);
  assert.equal(summarizeMap({members,rawPath:null}).providerPositions,false);
  const changed = members.map((p,i) => ({...p,estimated:i%5+1,laneRole:i===0?4:p.laneRole}));
  const row = summarizeMap({members:changed,rawPath:'test'});
  assert(row.providerPositions && row.lanes && !row.laneGpmPositions && !row.physicalLanes);
  assert.equal(summarizeMap({members:changed.map((p,i)=>i===8?{...p,estimated:5}:p),rawPath:'test'}).providerPositions,false);
});
