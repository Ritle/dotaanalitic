import {test} from 'node:test';
import assert from 'node:assert/strict';
import {summarizeSides} from '../../tools/research/bo3-vps/account-side-coverage.mjs';
import {selection} from '../../tools/research/bo3-vps/priority-accounts-8482.mjs';

function example(map,swap=false) {
  return Array.from({length:10},(_,i)=>{
    const dire=(i>=5)!==swap;
    return {map,slot:(dire?128:0)+i%5,side:dire?'dire':'radiant',player:String(i+1),account:String(i+100)};
  });
}

test('flags opposite-side links for the same ID in either direction, irrespective of array order',()=>{
  const first=example('1'),second=example('2',true);
  first[0].player=null;
  first[6].player=null;
  const report=summarizeSides([...second,...first].reverse(),new Map([['100','verified'],['106','conflict']]));
  assert.equal(report.bothSides,10);
  assert.equal(report.mixedAccounts,2);
  assert.equal(report.complete,1);
  assert.equal(report.radiant.verified,1);
  assert.equal(report.dire.conflict,1);
  for(const side of [report.radiant,report.dire]) {
    assert.equal(side.otherSideLinked,1);
    assert.equal(side.oneSideGaps,0);
    assert.equal(side.rareSlots,10);
    assert.equal(side.gaps,1);
  }
});

test('distinguishes accounts absent everywhere from missing source IDs and counts maps once',()=>{
  const maps=['1','2','3'].map(m=>example(m));
  for(const rows of maps)rows[7].player=null;
  maps[0][3].account=null;
  maps[0][3].player=null;
  const report=summarizeSides(maps.flat(),new Map([['107','unknown']]));
  assert.equal(report.gapAccounts,1);
  assert.equal(report.mixedAccounts,0);
  assert.equal(report.dire.unknown,3);
  assert.equal(report.dire.rareGaps,0);
  assert.equal(report.dire.oneSideGaps,3);
  assert.equal(report.radiant.noSource,1);
  assert.equal(report.radiant.gaps,0);
  assert.equal(report.radiant.rareSlots,2);
  assert.equal(summarizeSides([],new Map()).maps,0);
});

test('rejects duplicate or malformed positions and missing resolution data',()=>{
  for(const delta of [{slot:0},{slot:127},{side:'dire'},{account:'100'},{player:'1'},{player:null}]) {
    const rows=example('1');
    Object.assign(rows[1],delta);
    assert.throws(()=>summarizeSides(rows,new Map()));
  }
  assert.throws(()=>summarizeSides(example('1').slice(1),new Map()));
});

test('CDUB review follows the two accounts that exchange Dire slots across maps',async()=>{
  const group=await selection('cdub');
  assert(group.reviewedAt>(await selection('asia')).reviewedAt);
  assert.equal(group.source.length,4);
  const rows=group.source.flatMap(s=>s.positions.map(p=>({...p,account:s.account})));
  assert(rows.every(r=>r.team==='10302083' && r.slot>=128));
  const order=map=>rows.filter(r=>r.map===map).sort((a,b)=>a.slot-b.slot).map(r=>r.account);
  assert.deepEqual(order('9042361915'),['167291622','70540189','83871693','250375405']);
  assert.deepEqual(order('9042407280'),['70540189','167291622','83871693','250375405']);
});
