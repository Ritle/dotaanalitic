import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkRows,queryFor,selectPilot} from '../../tools/research/bo3-rematch-explorer-pilot.mjs';

const start=1704067200;
const cutoff=String((start+4)*1000000);
const target={id:'42',league:'3',cutoff,keys:['1/2/3/4/5','10/6/7/8/9']};
const accountSlots=[0,1,2,3,4,128,129,130,131,132];
const row={id:'100',league:'7',series:'8',start_time:start,duration:3,tier:'professional',lobby_type:1,total:1,
  players:[6,7,8,9,10,1,2,3,4,5].map((a,i)=>[accountSlots[i],String(a)])};

test('checks both actual sides, strict cutoff, exclusions and completeness',()=>{
  assert.equal(checkRows([row],target,['3']).candidates[0].id,'100');
  const changed={...row,players:row.players.map(([slot,a])=>[slot,a==='2'?'20':a])};
  assert.equal(checkRows([changed],target,['3']).candidates.length,0);
  assert.equal(checkRows([{...row,players:row.players.slice(0,9)}],target,['3']).incompleteSlots,1);
  assert.throws(()=>checkRows([{...row,duration:4}],target,['3']));
  assert.throws(()=>checkRows([row],target,['7']));
  assert.throws(()=>checkRows([{...row,total:2}],target,['3']));
});

test('queries only numeric anchors and samples the outer dates after controls',()=>{
  const query=queryFor(target,['3']);
  assert.match(query,/a\.account_id=1 AND b\.account_id=10/);
  assert.match(query,/m\.start_time\+m\.duration<1704067204/);
  assert.throws(()=>queryFor({...target,cutoff:'0 OR TRUE'},['3']));
  const rows=[target,...[3,2,1].map(i=>({...target,id:String(i),cutoff:String(Number(cutoff)+i)}))];
  assert.deepEqual(selectPilot(rows,new Set(['42'])).map(r=>r.id),['42','1','3']);
});
