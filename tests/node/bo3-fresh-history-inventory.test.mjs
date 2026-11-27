import assert from 'node:assert/strict';
import test from 'node:test';
import {inventory} from '../../tools/research/bo3-fresh-history-inventory.mjs';
import {windowSeconds} from '../../tools/research/bo3-fresh-history-scope.mjs';

const cutoff=1800000000, accounts=Array.from({length:10},(_,i)=>String(11+i));
const target={edition:'200',seriesId:'1',accounts,cutoff,historySha256:'synthetic',baseline:new Set(['105']),
  excludedMapIds:new Set(['9999']),
  lastBaselineEnd:accounts.map(()=>cutoff-windowSeconds-20)};
const iso=s=>new Date(s*1000).toISOString();
function map(id,end,overrides={}) {
  return {id,league:'100',tier:'professional',start_time:end-600,duration:600,radiant:'30',dire:'40',
    players:accounts.map((p,i)=>[i<5?i:123+i,p]),fetchedAt:iso(end),confirmedAt:null,provider:'opendota_explorer',...overrides};
}
test('windows use completion, equal confirmation is late and reused maps count once per series',()=>{
  const rows=[map('101',cutoff-windowSeconds),map('102',cutoff-1,{confirmedAt:iso(cutoff),provider:'local_opendota_receipt'}),
    map('103',cutoff),map('104',cutoff-windowSeconds-1),map('105',cutoff-5),map('106',cutoff-2)];
  rows.push({...rows.at(-1),provider:'local_opendota_receipt',receiptId:'999',confirmedAt:iso(cutoff-1)});
  const result=inventory([target,{...target,seriesId:'2',cutoff:cutoff+1}],rows);
  assert.deepEqual(result.rows[0].additionalIds,['101','102','106']);
  assert.deepEqual(result.rows[0].timelyIds,['106']);
  assert.deepEqual(result.rows[1].timelyIds,['102','106']);
  assert.equal(result.rows[0].alreadyUsed,1);assert.equal(result.summary.distinctMaps,4);
  assert.equal(result.summary.mapSeriesPairs,6);assert.equal(result.summary.freshBefore,0);assert.equal(result.summary.freshAfter,20);
});
test('require complete sides and consistent Steam32 slots and include only actual lineup participants',()=>{
  const r=map('111',cutoff-2),duplicate=r.players.map(pair=>[...pair]);duplicate[1][1]=duplicate[0][1];
  const partial={...r,players:r.players.slice(1)},other=r.players.map(([slot,id])=>[slot,String(Number(id)+100)]);
  const changed={...r,players:r.players.map(([s,p])=>[s,s===0?'99':p])};
  const excluded=inventory([target],[r,changed,{...r,id:'112',players:duplicate},{...r,id:'113',players:other},
    {...partial,id:'114'},{...r,id:'115',radiant:r.dire}]);
  assert.equal(excluded.summary.distinctMaps,0);assert.equal(excluded.held.length,4);
  assert.equal(inventory([target],[r,partial]).summary.distinctMaps,1);
  assert.throws(()=>inventory([target],[{...r,league:target.edition}]),/target edition/);
  assert.throws(()=>inventory([target],[{...r,id:'9999'}]),/target map ID/);
});
