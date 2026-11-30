import assert from 'node:assert/strict';
import test from 'node:test';
import {applyHistory,historicalWinner,summarizeChanges} from '../../tools/research/bo3-four-rematch-adjustment.mjs';

const a=['1','2','3','4','5'], b=['6','7','8','9','10'];
const target={id:'201',league:'2',cutoff:'8000000',keys:[a.join('/'),b.toSorted().join('/')],
  control:0.48,prior:['1/101'],winner:'B'};
const first={id:'11',start:'1000000',end:'2000000',radiant:'20',dire:'30',teamA:a,teamB:b,radiantWon:true};
const second={id:'12',start:'3000000',end:'4000000',radiant:'30',dire:'20',teamA:b,teamB:a,radiantWon:false};
const record={target:'201',cutoff:target.cutoff,league:'1',series:'101',bestOf:3,teams:['30','20'],
  maps:[first,second],wins:[0,2],winner:'20',end:second.end,winnerTargetSide:'A'};

test('credits the same winning five after side changes and counts duplicate sources once',()=>{
  const row=applyHistory(target,[record,record]);
  assert.equal(row.wins,1);
  assert.equal(row.adjusted,0.53);
  assert.equal(applyHistory({...target,winner:'A'},[record]).adjusted,row.adjusted);
  assert.equal(historicalWinner({...target,keys:target.keys.toReversed()},{...record,winnerTargetSide:'B'}),'B');
  assert.equal(applyHistory({...target,prior:[]},[]).adjusted,target.control);
});

test('rejects unavailable prior results, changed fives and discrepancies in winner or coverage',()=>{
  for (const changes of [{bestOf:2},{maps:[first]},{wins:[2,0]},{winner:'30'},{winnerTargetSide:'B'},
    {maps:[first,{...second,teamB:['1','2','3','4','11']}]}]) {
    assert.throws(()=>historicalWinner(target,{...record,...changes}));
  }
  assert.throws(()=>historicalWinner({...target,cutoff:second.end},{...record,cutoff:second.end}));
  assert.throws(()=>applyHistory(target,[]));
});

test('separates corrected picks, newly wrong picks and moves to even odds',()=>{
  const rows=[
    {id:'1',control:0.48,adjusted:0.52,winner:'A'},
    {id:'2',control:0.51,adjusted:0.49,winner:'A'},
    {id:'3',control:0.51,adjusted:0.50,winner:'B'},
    {id:'4',control:0.51,adjusted:0.53,winner:'B'}
  ];
  const result=summarizeChanges(rows);
  assert.deepEqual(result.changedIds,['1','2','3']);
  assert.deepEqual([result.corrected,result.introduced,result.changedWithTie],[1,1,1]);
});
