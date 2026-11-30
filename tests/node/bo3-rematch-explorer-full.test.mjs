import assert from 'node:assert/strict';
import {test} from 'node:test';
import {indexCandidates,validatePage} from '../../tools/research/bo3-rematch-explorer-full.mjs';
import {queryFor} from '../../tools/research/bo3-rematch-explorer-pilot.mjs';

const start=1704067200;
const target={keys:['1/2/3/4/5','10/6/7/8/9'],cutoff:String((start+60)*1000000)};
const excluded=['5'];
function row(id,total) {
  return {id:String(id),league:'6',series:'30',start_time:start,duration:10,tier:'premium',lobby_type:1,total,
    players:[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(i+1)])};
}
test('accepts consecutive pages and reports remaining rows without adding candidates twice',()=>{
  const head=validatePage(Array.from({length:400},(_,i)=>row(i+1,401)),target,excluded,null,null);
  assert.deepEqual([head.returned,head.remaining,head.after],[400,1,'400']);
  assert.equal(head.candidates.length,400);
  const tail=validatePage([row(401,1)],target,excluded,head.after,head.remaining);
  assert.deepEqual([tail.returned,tail.remaining,tail.after],[1,0,'401']);
  assert.match(queryFor(target,excluded,'400'),/m.match_id>400/);
});
test('rejects changed totals, incomplete pages, shuffled rows and duplicate cursors',()=>{
  assert.throws(()=>validatePage([],target,excluded,'400',1),/changed/);
  assert.throws(()=>validatePage([row(401,2)],target,excluded,'400',2),/incomplete/);
  assert.throws(()=>validatePage([row(400,1)],target,excluded,'400',1),/out of order/);
  assert.throws(()=>validatePage([row(401,2),row(400,2)],target,excluded,null,null),/out of order/);
  assert.throws(()=>queryFor(target,excluded,'400 OR TRUE'));
});

test('indexes one series across targets while keeping unresolved target bindings visible',()=>{
  const a={id:'1',league:'6',series:'30',start:1,end:2};
  const unbound={...a,id:'2',series:'0'};
  const rows=[{id:'10',candidates:[a]},{id:'11',candidates:[a,unbound]}];
  const result=indexCandidates(rows,new Set(['6/30/10']));
  assert.deepEqual([result.uniqueMaps,result.uniqueSeries,result.unresolvedSeries],[2,1,1]);
  assert.deepEqual(result.queue[0].unresolved,['11']);
  assert.deepEqual(result.mapsWithoutSeries,[{league:'6',id:'2',targets:['11']}]);
  assert.throws(()=>indexCandidates([...rows,{id:'12',candidates:[{...a,end:3}]}],new Set()),/conflicting/);
});
