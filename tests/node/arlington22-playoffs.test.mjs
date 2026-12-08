import test from 'node:test';
import assert from 'node:assert/strict';
import {selectNode,ambiguousSlots} from '../../tools/research/reconcile-arlington22-playoffs.mjs';

const utc=s=>new Date(s*1000).toISOString();
const teamPair='12,34';
const map=(id,from,to)=>({id,series_type:1,teamPair,start:from*1000,end:to*1000});
const maps=[map('1',8,20),map('2',30,48),map('3',36,51),map('4',60,80)];
const game=(position,from,to)=>({position,status:'finished',forfeit:false,nativeId:null,beginAt:utc(from),endAt:utc(to)});
const games=[game(1,10,22),game(2,31,53),game(3,62,81)];
const sides=[['12','a'],['34','b']];
const fixture={beginAt:utc(10),endAt:utc(81)};
const entry={seriesId:'9',maps:['1','2','3','4']};
const node={...entry,nodeId:'8',type:2,started:true,completed:true};
const grid={nodes:[node],infos:[{...entry,type:1}]};
const groups=new Map([['9',{sides,maps}]]);

test('preserves both candidate IDs for the middle game',()=>{
  assert.deepEqual(ambiguousSlots(games,maps,teamPair).map(r=>r.candidates),[['1'],['2','3'],['4']]);
});
test('rejects duplicate assignments and unexplained native maps',()=>{
  assert.throws(()=>ambiguousSlots([game(1,10,35),...games.slice(1)],maps,teamPair));
  assert.throws(()=>ambiguousSlots(games,[...maps,map('5',90,110)],teamPair));
});
test('selects by stage, pair and date even for teams meeting multiple times',()=>{
  const otherMaps=[map('0',1,5)];
  const g=new Map([...groups,['7',{sides,maps:otherMaps}]]);
  const other={...node,nodeId:'6',seriesId:'7',maps:['0']};
  assert.equal(selectNode(fixture,['34','12'],g,{...grid,nodes:[other,node]}).node.nodeId,'8');
  otherMaps[0]=map('0',12,22);
  assert.throws(()=>selectNode(fixture,['12','34'],g,{...grid,nodes:[other,node]}));
  assert.throws(()=>selectNode(fixture,['12','34'],groups,{...grid,infos:[{...entry,type:1,maps:['1','2','4']}]}));
});
