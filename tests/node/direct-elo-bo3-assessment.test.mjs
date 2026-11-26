import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {assessSynthetic,demoInput,thresholdCheck} from '../../tools/research/direct-elo-bo3-assessment.mjs';

function fixture(n) {
  const input=demoInput();
  input.rows=input.rows.slice(0,n).map((r,i)=>({...r,editionId:String(1+i%2)}));
  return input;
}
const checks=r=>Object.fromEntries(r.checks.map(c=>[c.code,c]));
const close=(a,b)=>assert(Math.abs(a-b)<1e-12,`${a} != ${b}`);

test('inclusive thresholds accept equality; constant superiority rejects equality',()=>{
  for(const [op,value,pass] of [['<',0,false],['<=',0.01,true],['>=',0.8,true],['>=',null,false]]){
    assert.equal(thresholdCheck('test',value,op,value??0).passed,pass);
  }
});

test('100 scored across two editions at exactly 80% coverage proceeds, 100/126 does not',async()=>{
  const input=fixture(125);
  input.rows=input.rows.map((r,i)=>i<100?r:{seriesId:r.seriesId,editionId:r.editionId,status:'unavailable',reason:'HISTORY'});
  const at=await assessSynthetic(input);
  assert.equal(at.scored,100);
  assert.equal(at.excluded.length,25);
  assert(checks(at).COVERAGE.passed && checks(at).ECE_UPPER95);
  input.rows.push({...input.rows.at(-1),seriesId:'126'});
  const below=await assessSynthetic(input);
  assert.equal(below.status,'insufficient_evidence');
  assert.deepEqual(below.reasons,['COVERAGE']);
  assert.equal(checks(below).ECE_UPPER95,undefined);
});

test('empty, incomplete, too small and single-edition inventories report structural reasons',async()=>{
  const empty=await assessSynthetic(fixture(0));
  assert.equal(checks(empty).COVERAGE.actual,null);
  const input=fixture(99);
  input.inventoryComplete=false;
  input.rows.forEach(r=>{r.editionId='1';});
  const r=await assessSynthetic(input);
  assert.deepEqual(r.reasons,['COMPLETE_INVENTORY','SCORED_SERIES','SCORED_EDITIONS','MINIMUM_HALF']);
});

test('numeric key resolves simultaneous starts; final temporal half and paired loss differ',async()=>{
  const input=fixture(100);
  for(const [i,r] of input.rows.entries()) {
    Object.assign(r,{startedAt:input.rows[0].startedAt,difference:400*Math.log10(3),teamAWon:i<75});
  }
  const r=await assessSynthetic(input);
  input.rows.reverse();
  assert.deepEqual(await assessSynthetic(input),r);
  const c=checks(r);
  close(c.BRIER.actual,0.1875);
  close(c.ECE.actual,0);
  close(c.ECE_UPPER95.actual,0.08);
  close(c.constantBrierUpper95.actual,-0.0275);
  close(c.iidBrierUpper95.actual,0.0043359375);
  assert(c.BRIER.passed && c.iidBrierUpper95.passed && !c.iidLogLossUpper95.passed);
  assert(c.FIRST_BRIER_DELTA.passed && !c.SECOND_BRIER_DELTA.passed);
  assert.equal(r.status,'failed');
});

test('zero Elo signal cannot pass strict paired superiority; odd half includes the last series',async()=>{
  const input=fixture(101);
  for(const r of input.rows) r.difference=0;
  input.rows.at(-1).difference=400;
  input.rows.at(-1).teamAWon=true;
  const c=checks(await assessSynthetic(input));
  close(c.FIRST_BRIER_DELTA.actual,0);
  close(c.SECOND_BRIER_DELTA.actual,((10/11-1)**2-0.25)/51);
  input.rows.at(-1).difference=0;
  const equal=checks(await assessSynthetic(input));
  assert.equal(equal.constantBrierUpper95.actual,0);
  assert.equal(equal.constantLogLossUpper95.passed,false);
  assert.equal(equal.iidLogLossUpper95.passed,true);
});

test('invalid identities, scope and labels fail before any statistical verdict',async()=>{
  for(const mutate of [
    input=>{input.syntheticOnly=false;},input=>{input.bestOf=5;},input=>{input.tier=2;},
    input=>{input.rows[0].seriesId=input.rows[1].seriesId;},input=>{input.rows[0].editionId='19696';},
    input=>{input.rows[0].completedAt='2026-11-23T12:42:00.000Z';},input=>{delete input.rows[0].teamAWon;},
    input=>{input.rows[0].difference=Infinity;}
  ]) {
    const input=fixture(2);
    mutate(input);
    await assert.rejects(assessSynthetic(input));
  }
});

test('normal CLI demo reproduces the frozen rehearsal including runtime and input digests',async()=>{
  const root=new URL('../../',import.meta.url);
  const file=fileURLToPath(new URL('tools/research/check-direct-elo-bo3.mjs',root));
  const published=await readFile(new URL('docs/evidence/s3-09-direct-elo-bo3-rehearsal.json',root),'utf8');
  const report=JSON.parse(published);
  const {manifestSha256,inputSha256,...expected}=report;
  assert.deepEqual(await assessSynthetic(demoInput()),expected);
  const manifest=spawnSync(process.execPath,[file,'--manifest'],{encoding:'utf8'});
  assert.equal(manifest.status,0,manifest.stderr);
  const sameFreeze=manifest.stdout===await readFile(new URL('docs/evidence/s3-09-direct-elo-bo3-executable.json',root),'utf8');
  const result=spawnSync(process.execPath,[file,'--demo'],{encoding:'utf8'});
  if(sameFreeze) {
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,published);
    const directory=await mkdtemp(join(tmpdir(),'bo3-input-')),path=join(directory,'fixture.json');
    try {
      await writeFile(path,JSON.stringify(fixture(0)));
      const fileRun=spawnSync(process.execPath,[file,path],{encoding:'utf8'});
      assert.equal(fileRun.status,0,fileRun.stderr);
      assert.equal(JSON.parse(fileRun.stdout).status,'insufficient_evidence');
    } finally {
      await unlink(path);
      await rmdir(directory);
    }
  } else {
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/frozen executable or runtime differs/);
  }
  assert.equal(report.status,'passed');
  assert.equal(report.syntheticOnly,true);
  assert.equal(report.activationAllowed,false);
  assert.equal(report.deployable,false);
  assert.deepEqual(report.reasons,[]);
});
