import assert from 'node:assert/strict';
import test from 'node:test';
import {editionInfluence} from '../../tools/research/bo5-edition-influence.mjs';

const row=(series,group,stage,elo,byStage,upperWon)=>({series,group,edition:group+' '+stage,stage,
  upperWon,probabilities:{elo,byStage,neutral:0.5}});
const rows=[row('1','A','qualifier',0.6,0.4,false),row('2','B','main',0.5,0.6,true),
  row('3','A','main',0.7,0.7,false)];

test('omits the entire edition and measures the original probabilities on the remainder',()=>{
  const {editions}=editionInfluence(rows);
  const a=editions[0];
  assert.equal(a.edition,'A main');
  assert.deepEqual(a.omittedSeries,['1','3']);
  assert.deepEqual(a.remainingSeries,['2']);
  assert.equal(a.retained.byStage.brier,(1-0.6)**2);
  assert.equal(a.retained.byStage.logLoss,-Math.log(0.6));
  assert.equal(a.retained.elo.ties,1);
  assert.deepEqual(a.switches.map(s=>[s.series,s.correct]),[['1',true]]);
  assert.deepEqual(editions[1].switches,[]);
});

test('per-series weighted contributions from differently sized editions sum to each full loss difference',()=>{
  const {editions,difference}=editionInfluence(rows);
  for(const baseline of ['elo','neutral']) for(const metric of ['brier','logLoss']) {
    const total=editions.reduce((sum,e)=>sum+e.contribution[baseline][metric],0);
    assert(Math.abs(total-difference[baseline][metric])<1e-14);
  }
});

test('refuses duplicate series, an empty remainder, invalid probabilities and a changed neutral baseline',()=>{
  assert.throws(()=>editionInfluence([...rows,rows[0]]),/duplicate/);
  assert.throws(()=>editionInfluence([rows[0]]),/two editions/);
  assert.throws(()=>editionInfluence([rows[0],row('4','B','main',1.1,0.7,true)]));
  assert.throws(()=>editionInfluence([{...rows[0],probabilities:{...rows[0].probabilities,neutral:0.49}},rows[1]]));
});
