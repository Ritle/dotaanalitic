import assert from 'node:assert/strict';
import test from 'node:test';
import {queryFor,screenSeries} from '../../tools/research/bo5-history-shortfall.mjs';

const players=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(100+i)]);
const first={id:'21',league:'7',series:'9',series_type:1,radiant:'11',dire:'12',
  start_time:120,duration:20,lobby_type:1,tier:'professional',result_recorded:true,players};
const second={...first,id:'22',start_time:150,radiant:first.dire,dire:first.radiant};
const screen=(maps,excluded=new Set(),identity=id=>id)=>screenSeries(maps,200,100,excluded,identity);

test('requires the whole source group to finish strictly before the target start',()=>{
  assert.deepEqual(screen([second,first]),[]);
  assert.deepEqual(screen([first,{...second,start_time:180}]),['OUTSIDE_WINDOW_OR_OVERLAP']);
  assert.deepEqual(screen([first,{...second,start_time:139}]),['OUTSIDE_WINDOW_OR_OVERLAP']);
  assert.deepEqual(screen([first,{...second,series:'10'}]),['FORMAT_OR_MEMBERSHIP_INCOMPLETE']);
  assert.deepEqual(screen([first,{...second,id:first.id}]),['FORMAT_OR_MEMBERSHIP_INCOMPLETE']);
});

test('removes whole groups by either map or series exclusion and verifies every lineup',()=>{
  assert.deepEqual(screen([first,second],new Set(['22'])),['EXCLUDED_SERIES_OR_MAP']);
  assert.deepEqual(screen([first,second],new Set(['opendota:9'])),['EXCLUDED_SERIES_OR_MAP']);
  assert.deepEqual(screen([first,{...second,players:players.slice(1)}]),['UNVERIFIED_LINEUP']);
  assert.deepEqual(screen([first,second],new Set(),()=> '100'),['UNVERIFIED_LINEUP']);
  assert.deepEqual(screen([first,{...second,result_recorded:false}]),['UNVERIFIED_PRO_METADATA']);
});

test('the source SQL projects only whether a result exists',()=>{
  const query=queryFor([{account:'105',cutoff:200}],100);
  assert.equal(query.match(/radiant_win\b/g).length,2);
  assert.equal(query.match(/radiant_win IS NOT NULL\b/g).length,2);
  assert.throws(()=>queryFor([{account:'105 OR 1=1',cutoff:200}],100));
});
