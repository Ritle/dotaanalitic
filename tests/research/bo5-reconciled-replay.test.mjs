import assert from 'node:assert/strict';
import test from 'node:test';
import {checkTargets,summarize} from '../../tools/research/bo5-reconciled-replay.mjs';

const first={id:'1',mapIds:['11','12','13','14'],firstMap:'11',fragments:['1','2'],sourceSeries:'1',
  teamAId:'23',teamBId:'45',teamAWon:true};
const second={...first,id:'3',mapIds:['21','22','23'],firstMap:'21',fragments:['3'],sourceSeries:'3'};

test('one meeting can use multiple fragments; a map or fragment cannot be assigned twice',()=>{
  assert.doesNotThrow(()=>checkTargets([first,second]));
  assert.throws(()=>checkTargets([first,{...second,mapIds:['21','13','23']}]),/official map/);
  assert.throws(()=>checkTargets([first,{...second,fragments:['3','2']}]),/fragment/);
  assert.throws(()=>checkTargets([{...first,firstMap:'14'},second]));
});

test('keeps unavailable meetings in coverage and scores all methods on the same ready rows',()=>{
  const result=summarize([{...first,probability:0.75},{...second,probability:null}]);
  assert.deepEqual([result.targets,result.ready,result.elo.correct,result.neutral.ties],[2,1,1,1]);
  assert.equal(result.elo.brier,0.0625);
  assert.equal(result.neutral.brier,0.25);
});
