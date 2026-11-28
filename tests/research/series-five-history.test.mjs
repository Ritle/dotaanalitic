import assert from 'node:assert/strict';
import test from 'node:test';
import {completeSeries,priorFor} from '../../tools/research/series-five-history.mjs';

const a=['1','2','3','4','5'], b=['6','7','8','9','10'];
const native={id:'11',league:'7',teams:['A','B'],start:1,maps:['12','13']};
const first={id:'12',start:'1000000',end:'1500000',radiant:'A',dire:'B',teamA:a,teamB:b,radiantWon:true};
const next={id:'13',start:'2000000',end:'2500000',radiant:'B',dire:'A',teamA:b,teamB:a.toReversed(),radiantWon:false};
test('maps count once for an unchanged five through side and slot swaps',()=>{
  const h=completeSeries(native,3,[next,first]);
  assert.deepEqual(h.wins,[2,0]);
  assert.deepEqual(h.keys,['1/2/3/4/5','10/6/7/8/9']);
  const sub=completeSeries(native,3,[first,{...next,teamA:['6','7','8','9','11']}]);
  assert.deepEqual(sub.keys,[h.keys[0],null]);
  assert.deepEqual(priorFor({id:'other',cutoff:'2500001',keys:h.keys},[sub],()=>true),[['11'],[]]);
});
test('incomplete meetings, overlaps, post-clinch games and malformed rosters cannot contribute',()=>{
  assert.equal(completeSeries(native,3,[first]),null);
  assert.equal(completeSeries(native,3,[first,{...next,radiantWon:true}]),null);
  assert.equal(completeSeries(native,3,[first,{...next,start:'1499999'}]),null);
  assert.equal(completeSeries({...native,maps:['12','13','14']},3,[first,next,{...next,id:'14',start:'3000000',end:'3500000'}]),null);
  assert.throws(()=>completeSeries(native,3,[first,{...next,teamB:b}]));
  assert.throws(()=>completeSeries(native,3,[first,{...next,teamB:['1','2','3','4','unknown']}]));
});
test('freeze, own series, exact end boundary and unfinished series stay outside history',()=>{
  const h=completeSeries(native,3,[first,next]);
  const t={id:'target',cutoff:'2500000',keys:h.keys};
  const earlier={...h,id:'earlier',end:'2499999'};
  const history=[h,earlier,{...earlier,id:'held'},{...earlier,id:t.id},{...h,id:'later',end:'2500001'}];
  assert.deepEqual(priorFor(t,history,s=>s.id!=='held'),[['earlier'],['earlier']]);
});
