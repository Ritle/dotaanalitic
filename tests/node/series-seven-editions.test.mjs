import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {compareEditions,poolEditions} from '../../tools/research/compare-bo3-editions.mjs';

test('pooling gives every series equal weight even when tournaments differ in size',()=>{
  const group=(n,elo,bo3)=>({n,correct:n,ties:0,elo:{brier:elo,logLoss:elo},bo3:{brier:bo3,logLoss:bo3}});
  const result=poolEditions([group(1,0.75,0.25),group(3,0.25,0.75)]);
  assert.equal(result.n,4);
  assert.deepEqual(result.elo,{brier:0.375,logLoss:0.375});
  assert.deepEqual(result.bo3MinusElo,{brier:0.25,logLoss:0.25});
});

test('all seven omissions exclude exactly one whole edition and reproduce the published comparison',async()=>{
  const report=await compareEditions();
  const file=new URL('../../docs/evidence/s3-09-seven-edition-comparison.json',import.meta.url);
  assert.equal(await readFile(file,'utf8'),JSON.stringify(report,null,2)+'\n');
  assert.deepEqual(report.leaveOneOut.map(row=>row.omitted),report.editions.map(row=>row.edition));
  for(const [index,remaining] of report.leaveOneOut.entries()) {
    const omitted=report.editions[index];
    for(const key of ['n','correct','ties']) assert.equal(remaining[key]+omitted[key],report.pooled[key]);
    for(const model of ['elo','bo3']) for(const metric of ['brier','logLoss']) {
      const sum=remaining[model][metric]*remaining.n+omitted[model][metric]*omitted.n;
      assert(Math.abs(sum-report.pooled[model][metric]*report.pooled.n)<1e-10);
    }
  }
});
