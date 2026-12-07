import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectMapOptions} from '../../tools/research/review-epic-2020-fragments.mjs';

const map=(id,series,start)=>({match_id:id,series_id:series,series_type:1,start_time:start,duration:5});
const a=map('11','7',10), b=map('12','7',20), c=map('13','7',30), other=map('14','8',31);
const node=(nodeId,seriesId,maps)=>({nodeId,seriesId,maps,type:2,started:true,completed:true});
const grid={nodes:[node('1','7',['11','12','13']),node('2','8',['14'])],
  infos:[{seriesId:'7',type:1,maps:['11','12','13']},{seriesId:'8',type:1,maps:['14']}]};

test('a BO3 node must cover one complete choice of maps in order',()=>{
  const results=inspectMapOptions([[a],[b],[c,other]],grid);
  assert.deepEqual(results.map(r=>r.matchesFullNode),[true,false]);
  assert(results[1].issues.includes('multiple_valve_nodes'));
  assert.equal(inspectMapOptions([[a],[{...b,start_time:12}],[c]],grid).length,0);
});

test('one completed fragment or conflicting series metadata cannot confirm a whole meeting',()=>{
  const partial={nodes:[grid.nodes[1]],infos:grid.infos};
  assert(!inspectMapOptions([[a],[b],[other]],partial)[0].matchesFullNode);
  assert(!inspectMapOptions([[a],[{...b,series_id:'9'}],[c]],grid)[0].matchesFullNode);
  assert(!inspectMapOptions([[a],[b],[other]],{nodes:[],infos:grid.infos})[0].matchesFullNode);
});

test('a completed two-map node cannot absorb a separate first map of a three-game fixture',()=>{
  const first=map('11','6',10);
  const fragments={nodes:[node('1','7',['12','13'])],
    infos:[{seriesId:'6',type:1,maps:['11']},{seriesId:'7',type:1,maps:['12','13']}]};
  assert(inspectMapOptions([[b],[c]],fragments)[0].matchesFullNode);
  const [whole]=inspectMapOptions([[first],[b],[c]],fragments);
  assert.deepEqual(whole.nodeIds,['1']);
  assert.deepEqual(whole.catalogueSeries,['6','7']);
  assert(whole.issues.includes('multiple_valve_series'));
  assert.equal(whole.matchesFullNode,false);
});
