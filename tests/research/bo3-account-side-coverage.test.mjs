import {test} from 'node:test';
import assert from 'node:assert/strict';
import {summarizeSides} from '../../tools/research/bo3-vps/account-side-coverage.mjs';
import {checkMapReceipts,selection} from '../../tools/research/bo3-vps/priority-accounts-8482.mjs';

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

test('The Bros review keeps the existing Dire slot 131 outside the batch',async()=>{
  const group=await selection('bros');
  assert(group.reviewedAt>(await selection('cdub')).reviewedAt);
  const rows=group.source.flatMap(s=>s.positions.map(p=>({...p,account:s.account})));
  assert(rows.every(r=>r.map==='9040938853' && r.team==='9866035'));
  assert.deepEqual(rows.map(r=>[r.slot,r.account,r.hero]),[
    [128,'222983091','Tiny'],[129,'1063987281','Ember Spirit'],
    [130,'334637539','Winter Wyvern'],[132,'856901739','Dark Seer']
  ]);
});

test('every receipt must agree on team, hero and unique slot for both sides',()=>{
  const rows=[{map:'7',slot:1,account:'21',team:'8',hero:'Tiny'},
    {map:'7',slot:128,account:'22',team:'9',hero:'Puck'}];
  const players=rows.map(({slot,account,hero})=>({slot:String(slot),account,hero})).reverse();
  const record={map:'7',sourceMap:'7',accepted:true,radiant:'8',dire:'9',players};
  checkMapReceipts(rows,[record,record]);
  assert.throws(()=>checkMapReceipts(rows,[]));
  for(const delta of [{sourceMap:'8'},{accepted:false},{dire:'8'},{radiant:null},{players:[]},
    {players:[...players,{...players[0],slot:'129'}]},{players:[...players,{...players[1],account:'23'}]},
    {players:[players[0],{...players[1],hero:'Puck'}]}]) {
    assert.throws(()=>checkMapReceipts(rows,[record,{...record,...delta}]),/mismatch/);
  }
});
