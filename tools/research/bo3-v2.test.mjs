import assert from 'node:assert/strict';
import test from 'node:test';
import {seriesLabel} from './bo3-v2-results.mjs';
import {assessHistorical} from './bo3-v2-gate.mjs';
import {assessSynthetic,demoInput} from './direct-elo-bo3-assessment.mjs';
import {replay} from './bo3-v2-features.mjs';

const a=['1','2','3','4','5'],b=['6','7','8','9','10'];
test('completion at first map start cannot affect counts or Elo',()=>{
  const history=Array.from({length:5},(_,i)=>({id:String(i+1),start:10*i+1,end:10*i+5,players:[...a,...b],won:true}));
  const [same,later]=replay(history,[{start:45,seriesId:'11',a,b},{start:46,seriesId:'12',a:b,b:a}]);
  assert.equal(same.status,'unavailable');assert.deepEqual(same.counts,Array(10).fill(4));
  assert.equal(later.status,'ready');assert(later.difference<0);
});
test('whole-series result follows organizations through side swaps and rejects an extra map after clinch',()=>{
  const row={a,b,teamAId:'10',teamBId:'20',seriesId:'5',editionId:'2',mapIds:['1','2'],start:100,end:140};
  const first={series_id:'5',leagueid:2,radiant_team_id:'10',dire_team_id:'20',radiant_win:true,start_time:100,duration:10};
  const second={...first,radiant_team_id:'20',dire_team_id:'10',radiant_win:false,start_time:130};
  const maps=new Map([['1',first],['2',second],['3',{...first,start_time:150}]]);
  const slots=ids=>ids.map((account_id,i)=>({account_id,player_slot:i<5?i:i+123}));
  assert.deepEqual(seriesLabel(row,maps,{'1':slots([...a,...b]),'2':slots([...b,...a])}),{teamAWon:true,substitution:'no'});
  assert.equal(seriesLabel(row,maps,{'2':slots(['18',...b.slice(1),...a])}).substitution,'yes');
  assert.equal(seriesLabel(row,maps,{}).substitution,'unknown');
  assert.equal(seriesLabel({...row,mapIds:['1','2','3'],end:160},maps,{}),null);
  assert.equal(seriesLabel({...row,editionId:'15'},maps,{}),null);
});
test('real adapter reproduces every frozen numerical decision for passing and failing fixtures',async()=>{
  const input=demoInput();
  for(const reverse of [false,true]){
    const sample={...input,rows:input.rows.map(r=>({...r,teamAWon:reverse?!r.teamAWon:r.teamAWon}))};
    const pinned=await assessSynthetic(sample);
    const result=await assessHistorical({inventoryComplete:true,rows:sample.rows.map(r=>({...r,meetingId:r.seriesId}))});
    assert.equal(result.status,reverse?'failed':'passed');
    assert.deepEqual(result.checks,pinned.checks);assert.deepEqual(result.reasons,pinned.reasons);
  }
});
