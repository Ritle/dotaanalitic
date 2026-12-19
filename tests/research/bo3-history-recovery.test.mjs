import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {planSlot} from '../../tools/research/bo3-vps/recover-slots-8482.mjs';
import {historyUse,verifyGroup} from '../../tools/research/bo3-vps/review-qualifiers-8482.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132];
function fixture() {
  const link={matchId:'90',slots:[{slot:128,account:'129',sourceSlot:true}]};
  const rows=slots.map(slot=>({slot,account:String(slot+1),map:'90',ready:true,revision:'2',player:null}));
  const receipts=[{id:'7',map:'90',accepted:true,positions:[{slot:128,account:'129'}]}];
  const owners=new Map([['129',{playerId:'20',status:'verified',availability:'current_identity',observationIds:['proof:8']}]]);
  return [link,rows,receipts,owners];
}

test('recovery targets only the native Dire slot and becomes a no-op on repeat',()=>{
  const args=fixture();
  const plan=planSlot(...args);
  assert.deepEqual([plan.slot,plan.account,plan.player,plan.pending],[128,'129','20',true]);
  args[1][5].player='20';
  assert.equal(planSlot(...args).pending,false);
});

test('rejects unknown owners, conflicts, non-pro or frozen maps and slot drift',()=>{
  for(const change of [
    (l,r,p,o)=>o.clear(),(l,r,p,o)=>o.get('129').status='conflict',
    (l,r)=>r[0].ready=false,(l,r)=>r.pop(),(l,r)=>r[5].player='9',
    (l,r)=>r[5].account='1',(l,r)=>r[0].account='129',(l,r)=>r[0].player='20',
    (l,r,p,o)=>o.set('1',o.get('129')),(l,r,p)=>p.pop(),
    (l,r,p)=>p.push({...p[0],accepted:false}),(l,r,p)=>p[0].positions[0].slot=0,
    (l,r,p)=>p[0].positions.push({slot:2,account:'129'})
  ]) {
    const args=fixture();
    change(...args);
    assert.throws(()=>planSlot(...args),{name:'AssertionError'});
  }
});

function series() {
  const group={leagueId:'7',sourceSeriesId:'8',observedIds:['100','101']};
  const rows=group.observedIds.map((map,i)=>({map,series:'8',league:'7',lobby:1,format:1,start:1000+100*i,
    radiant:i?'2':'3',dire:i?'3':'2',slots:slots.map(s=>[s,String(s+1)])}));
  const old=rows.map(({map,series,league,start,radiant,dire})=>({id:map,series,league,start_time:start,radiant,dire}));
  const prior=rows.map(r=>({id:r.map,league:r.league,accounts:r.slots.map(p=>p[1])}));
  return [group,rows,old,prior];
}

test('whole series allows swapping sides but rejects missing siblings, changed teams and account drift',()=>{
  verifyGroup(...series());
  for(const change of [(g,r)=>r.pop(),(g,r,old)=>old.push({...old[1],id:'102'}),
    (g,r)=>r[0].dire='4',(g,r)=>r[0].series='9',(g,r)=>r[0].format=2,
    (g,r)=>r[0].slots[5][0]=5,(g,r)=>r[0].slots[0][1]='2',
    (g,r,old,prior)=>prior[0].accounts.reverse()]) {
    const args=series();
    change(...args);
    assert.throws(()=>verifyGroup(...args),{name:'AssertionError'});
  }
});

test('registered sibling excludes the whole series, exposure alone never grants admission',()=>{
  const ids=['1','2'],held=ids.map(id=>({id,reasons:['REGISTERED_MEMBER']}));
  assert.deepEqual(historyUse(ids,{allowed:[],held},new Set()).holdReasons,['REGISTERED_MEMBER']);
  assert.throws(()=>historyUse(ids,{allowed:[],held},new Set(['1'])));
  assert.throws(()=>historyUse(ids,{allowed:['2'],held:held.slice(0,1)},new Set()));
  assert.throws(()=>historyUse(ids,{allowed:[],held:[]},new Set()));
  assert.deepEqual(historyUse(ids,{allowed:ids,held:[]},new Set(ids)).replayed,ids);
});

test('published recovery review accounts for every original slot and every shortlisted map once',async()=>{
  const load=async file=>JSON.parse(await readFile(new URL('../../docs/evidence/'+file,import.meta.url)));
  const source=await load('s3-09-history-8482.json');
  const {changed,remaining,qualifiers,scan}=await load('s3-09-recovery-8482.json');
  const original=new Set(source.links.flatMap(m=>m.slots.map(p=>m.matchId+'/'+p.slot)));
  assert.equal(changed,original.size);
  assert.equal(remaining,0);
  assert.equal(scan.purpose,'review_only');
  const later=scan.candidates.map(c=>c.matchId+'/'+c.slot);
  assert.equal(new Set(later).size,later.length);
  assert(later.every(key=>!original.has(key)));
  assert.deepEqual(qualifiers.groups.map(({leagueId,sourceSeriesId,observedIds})=>
    ({leagueId,sourceSeriesId,observedIds})),source.shortlist);
  const replay=await load('s3-09-bo3-fresh-paired-replay.json');
  const used=new Set(replay.rows.flatMap(row=>row.added));
  for(const g of qualifiers.groups) {
    assert.deepEqual(g.replayed,g.observedIds.filter(id=>used.has(id)));
    assert.equal(g.verifiedPerMap.length,g.observedIds.length);
    assert(g.verifiedPerMap.every(n=>Number.isInteger(n) && n>=0 && n<=10));
    if(g.holdReasons.length)assert.equal(g.replayed.length,0);
  }
});
