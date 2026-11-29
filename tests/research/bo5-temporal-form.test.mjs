import assert from 'node:assert/strict';
import {test} from 'node:test';
import {adjusted} from '../../tools/research/bo5-temporal-bracket.mjs';
import {evaluate,fitForm,upperFormDifference} from '../../tools/research/bo5-temporal-form.mjs';

test('the feature follows the upper team through changes of map side', () => {
  const teamA={playerScore:0.25},teamB={playerScore:-0.125};
  const row={upper:'8',lower:'9',externalTeams:{A:'9',B:'8'},teamA,teamB};
  assert.equal(upperFormDifference(row),-0.375);
  assert.equal(upperFormDifference({...row,externalTeams:{A:'8',B:'9'},teamA:teamB,teamB:teamA}),-0.375);
  assert.throws(() => upperFormDifference({...row,upper:'3'}));
  assert.throws(() => upperFormDifference({...row,teamB:{playerScore:null}}));
});

test('the coefficient solves the penalized score equation with either sign and preserves zero exactly', () => {
  for (const upperWon of [true,false]) {
    const baseline=0.7,x=0.8;
    const beta=fitForm([{baseline,x,upperWon}]);
    assert.equal(beta>0,upperWon);
    assert(Math.abs(4*beta+x*(adjusted(baseline,beta*x)-Number(upperWon)))<1e-12);
  }
  assert.equal(fitForm([]),0);
  assert.equal(fitForm([{baseline:0.5,x:0,upperWon:true}]),0);
});

test('training uses only completed other editions of the same stage; changing the target outcome cannot move its estimate', () => {
  const time=day=>'2026-01-'+String(day).padStart(2,'0')+'T12:00:00Z';
  const row=(series,group,day,extra={})=>({series,group,start:time(day),stage:'main',
    upperWon:true,x:0.5,baseline:0.62,stageTraining:[],...extra});
  const rows=[row('a','past',1),row('b','sameEnd',2),row('c','unknownEnd',1),
    row('q','past',1,{stage:'qualifier'}),row('target','current',4,{stageTraining:['a']})];
  const clocks={past:{endedAt:time(3)},sameEnd:{endedAt:time(4)},unknownEnd:{endedAt:null},current:{endedAt:time(6)}};
  const result=evaluate(rows,clocks);
  assert.equal(result[0].baseline,result[0].withForm);
  assert.equal(result.at(-1).beta,fitForm([rows[0]]));
  const target=rows.at(-1);
  const replace=changes=>evaluate([...rows.slice(0,-1),{...target,...changes}],clocks).at(-1);
  assert.equal(replace({upperWon:false}).withForm,result.at(-1).withForm);
  assert.equal(replace({x:0}).withForm,target.baseline);
  for (const id of ['target','b','c','q','a']) assert.throws(()=>replace({stageTraining:['a',id]}));
});
