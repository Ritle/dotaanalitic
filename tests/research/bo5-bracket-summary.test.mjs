import assert from 'node:assert/strict';
import test from 'node:test';
import {mergeFinals,summarizeFinals} from '../../tools/research/bo5-bracket-summary.mjs';

const row={series:'10',stage:'main',teamIdSource:'opendota',upper:'1',lower:'2',winner:'1',
  completedBeforeFinal:true,probabilityUpper:0.4,source:'first'};

test('combines repeat evidence by series while rejecting contradictory finalists or outcomes',()=>{
  const merged=mergeFinals([row,{...row,source:'second'}]);
  assert.equal(merged.length,1);
  assert.deepEqual(merged[0].sources,['first','second']);
  for(const change of [{upper:'3'},{winner:'2'},{stage:'qualifier'},{teamIdSource:'pandascore'},{probabilityUpper:0.6}]){
    assert.throws(()=>mergeFinals([row,{...row,...change,source:'second'}]));
  }
});

test('keeps missing Elo outside the paired sample and counts an exact tie separately',()=>{
  const rows=mergeFinals([row,{...row,series:'11',probabilityUpper:null},{...row,series:'12',probabilityUpper:0.5,winner:'2'}]);
  assert.deepEqual(summarizeFinals(rows),{finals:3,upperWins:2,lowerWins:1,
    paired:{n:2,upperWins:1,eloCorrect:0,eloTies:1},disagreements:{n:1,upperWins:1,eloCorrect:0,eloTies:0}});
});
