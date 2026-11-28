import assert from 'node:assert/strict';
import test from 'node:test';
import {completeClocks,routes} from '../../tools/research/bo5-historical-rest.mjs';

const upper={node:1,series:11,win:3,loss:2,parents:[0,0]};
const lower={node:2,series:12,win:3,loss:0,parents:[1,0]};
const final={node:3,series:13,type:3,win:0,loss:0,parents:[2,1]};

test('requires matching bracket links and a lower final fed by the upper loser',()=>{
  assert.deepEqual(routes([upper,lower,final],'13'),{status:'double_elimination',upper:'11',lower:'12'});
  assert.equal(routes([upper,{...lower,parents:[0,0]},final],'13').status,'unclassified_path');
  assert.equal(routes([upper,{...lower,win:0},final],'13').status,'unclassified_path');
  assert.equal(routes([upper,lower],'13').status,'target_node_missing');
});

test('requires every listed map and rejects wrong series, bad duration and overlap',()=>{
  const info={maps:['1','2'],seriesId:'11',type:1};
  const a={series_id:'11',series_type:1,leagueid:7,start_time:'100',duration:10};
  const clocks=new Map([['1',a],['2',{...a,start_time:'120'}]]);
  assert.deepEqual(completeClocks(info,'7',clocks),{start:100,end:130});
  assert.equal(completeClocks(info,'8',clocks),null);
  for(const change of [{start_time:'109'},{duration:0},{series_id:'12'}]) {
    clocks.set('2',{...a,start_time:'120',...change});
    assert.equal(completeClocks(info,'7',clocks),null);
  }
  clocks.delete('2');
  assert.equal(completeClocks(info,'7',clocks),null);
});
