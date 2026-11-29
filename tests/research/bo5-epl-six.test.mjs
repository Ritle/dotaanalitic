import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectGroup,accountCoverage,unrelatedUnbound} from '../../tools/research/bo5-epl-six.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(100+i)]);
const native={series_id:27,series_type:1,start_time:100,match_ids:['1','2'],team_id_1:11,team_id_2:22};
const map=(id,start,radiant,dire)=>({id,series:'27',league:'17381',radiant,dire,start_time:start,duration:9,
  tier:'professional',lobby_type:1,terminal:true,slots});
const maps=[map('1',100,'11','22'),map('2',120,'22','11')];
test('binds both played maps to the sweep, slots and strict cutoff, permitting swapped sides',()=>{
  const g=inspectGroup(native,maps.toReversed(),130);
  assert.equal(g.maps[1].end,129);
  assert.equal(g.maps[1].players[5].slot,128);
  for(const change of [{terminal:false},{id:'3'},{start_time:108},{slots:slots.slice(1)},{dire:'99'}])
    assert.throws(()=>inspectGroup(native,[maps[0],{...maps[1],...change}],130));
  assert.throws(()=>inspectGroup(native,maps,129));
});
test('unknown league maps need both a later clock and a positively different team',()=>{
  const g=inspectGroup(native,maps,200);
  const u={league:'17381',start_time:201,radiant:null,dire:'33'};
  assert(unrelatedUnbound([u],g,200));
  for(const change of [{start_time:200},{dire:null},{dire:'11'},{league:'other'}])
    assert.equal(unrelatedUnbound([u,{...u,...change}],g,200),false);
});
test('counts actual accounts once per new eligible map, including a substitute and a held group',()=>{
  const g=inspectGroup(native,maps,150);
  g.maps[1].players[0]={slot:0,account:'999'};
  const players=['100','999'].map(account=>({slot:0,account,usedMaps:4}));
  assert.deepEqual(accountCoverage(players,[{...g,allowed:true}],new Set(['1']),5).map(p=>p.projected),[4,5]);
  assert.deepEqual(accountCoverage(players,[{...g,allowed:false}],new Set(),5).map(p=>p.projected),[4,4]);
  assert.throws(()=>accountCoverage(players,[g,g],new Set(),5));
});
