import assert from 'node:assert/strict';
import test from 'node:test';
import {indexMetadata,candidates,teamLeads,screenLeads} from '../../tools/research/bo5-ten-final-history.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(i+100)]);
const map=(id,series,start_time)=>({id,series,league:'20',start_time,duration:5,slots});
test('counts a metadata map once per player and respects protected series, IDs and strict completion',()=>{
  const observation=map('1','a',10);
  const rows=indexMetadata([observation,observation,map('2','b',15),map('3','c',12),map('4','a',20),
    map('5','d',8),map('6','f',11),{...map('7','a',12),slots:slots.slice(1)}],new Set(['3']),new Set(['b']));
  const counts=candidates(rows,['100','123'],25,10,new Set(['6']));
  assert.deepEqual(counts.get('100'),{allDates:['1','5'],inWindow:['1']});
  assert.deepEqual(counts.get('123'),{allDates:[],inWindow:[]});
  assert.throws(()=>indexMetadata([observation,{...observation,duration:6}],new Set(),new Set()));
  assert.equal(indexMetadata([{...observation,slots:slots.map(([s])=>[s,'100'])}],new Set(),new Set()).length,0);
});
test('lists earlier team appearances without assigning their maps to individual players',()=>{
  const series=(id,start,a,b)=>({series_id:id,start_time:start,team_id_1:a,team_id_2:b,match_ids:[String(id)]});
  const valve={series_infos:[series(10,100,1,2),series(9,100,1,2),series(8,90,3,1),
    series(7,80,2,1),series(6,75,4,2),series(5,50,4,1)]};
  const target={series:'10',maps:['10'],start:new Date(100000).toISOString()};
  const result=teamLeads(valve,target,60,new Set(['7']),new Set(['6']));
  assert.deepEqual(result.map(r=>r.series.map(s=>s.id)),[['8'],[]]);
  assert.throws(()=>teamLeads(valve,{...target,maps:['9']},60,new Set(),new Set()));
});
test('either a map or a series hit flags the whole group, shared opponents count once',()=>{
  const series=[{id:'1',maps:['10','11']},{id:'2',maps:['20']},{id:'3',maps:['30']}];
  const checked=screenLeads([{series},{series:series.slice(0,1)}],{mapIds:['11'],openDotaSeriesIds:['2']});
  assert.deepEqual(checked.map(s=>[s.id,s.directOverlap]),[['1',true],['2',true],['3',false]]);
});
