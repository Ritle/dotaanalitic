import assert from 'node:assert/strict';
import test from 'node:test';
import {bindChampionshipFinal} from '../../tools/research/review-bo3-2020-calendar.mjs';

const maps = [1,2,3].map(n => ({match_id:String(n),series_id:'17',series_type:2,start_time:100*n,duration:60}));
const final = {type:3,started:true,completed:true,nodeId:'4',seriesId:'17',maps:['1','2','3']};
const native = {grid:{nodes:[final]},nodes:[{node:4,win:0,loss:0}]};
const fixture = {games:maps.map((m,i) => ({position:i+1,forfeit:false,status:'finished',
  beginAt:new Date(m.start_time*1000).toISOString(),endAt:new Date((m.start_time+60)*1000).toISOString()}))};

test('binds only the completed championship final with overlapping game times and identical map IDs', () => {
  assert.equal(bindChampionshipFinal(maps,native,fixture).node,4);
  assert.throws(() => bindChampionshipFinal(maps,{...native,grid:{nodes:[final,final]}},fixture),/unique/);
  assert.throws(() => bindChampionshipFinal(maps,{...native,grid:{nodes:[{...final,maps:['1','2','2']}]}},fixture),/unique/);
  assert.throws(() => bindChampionshipFinal(maps.map(m=>({...m,start_time:m.start_time+60})),native,fixture),/unique/);
});
