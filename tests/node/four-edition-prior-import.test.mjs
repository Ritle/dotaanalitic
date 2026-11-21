import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {selectPriors} from '../../tools/research/four-edition-prior-import.mjs';

test('selection counts a shared earlier map once and respects each account cutoff',()=>{
  const cutoffs=new Map([['a',100],['b',70]]);
  const candidates=[
    {id:'11',end:70,players:['a','b']},{id:'12',end:60,players:['a','b']},
    {id:'13',end:50,players:['a','c']},{id:'14',end:40,players:['b','d']}];
  const selected=selectPriors(candidates,cutoffs,new Set(['a','b']),2);
  assert.deepEqual(selected.map(m=>m.id),['12','11','14']);
  assert.deepEqual(selectPriors([candidates[0]],new Map([['b',70]]),new Set(),1),[]);
});

test('known lineups take priority before adding a supporting profile',()=>{
  const candidates=[{id:'10',end:5,players:['a','x']},{id:'20',end:4,players:['a','b']}];
  const cutoffs=new Map([['a',10]]);
  assert.deepEqual(selectPriors(candidates,cutoffs,new Set(['a','b']),1).map(m=>m.id),['20']);
});

test('every selected map is outside all target editions and provides strictly earlier history',async()=>{
  const dir=new URL('../../docs/evidence/',import.meta.url);
  const discovery=JSON.parse(gunzipSync(await readFile(new URL('s3-09-four-edition-prior-discovery.json.gz',dir))));
  const plan=JSON.parse(await readFile(new URL('s3-09-four-edition-prior-import-plan.json',dir)));
  const selected=new Set(plan.maps);
  assert.equal(selected.size,plan.maps.length);
  const blocked=new Set();
  for(const tag of ['ti-2025','wallachia-s6','slam-iv']){
    const src=JSON.parse(gunzipSync(await readFile(new URL('s3-09-'+tag+'-membership.json.gz',dir))));
    for(const m of src.maps.data) blocked.add(m.match_id);
  }
  const summer=JSON.parse(gunzipSync(await readFile(new URL('s3-09-bo3-summer-sources.json.gz',dir))));
  for(const m of summer.openDota.rows.filter(r=>r.leagueid===18375)) blocked.add(m.match_id);
  for(const id of selected) {
    assert(!blocked.has(id));
    assert(discovery.receipt.rows.some(m=>m.match_id===id));
    assert.match(plan.captures[id],/^[a-f0-9]{64}$/);
  }
  for(const {account,cutoff} of discovery.accounts){
    const earlier=discovery.receipt.rows.filter(r=>selected.has(r.match_id) && r.end_time<cutoff && r.slots.some(([,p])=>p===account));
    assert(new Set(earlier.map(r=>r.match_id)).size>=5,account);
  }
});
