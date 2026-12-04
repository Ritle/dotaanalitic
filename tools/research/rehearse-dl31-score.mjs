import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {verifyDl31EvaluationBundle} from './verify-dl31-evaluation-bundle.mjs';
import {readDl31SchedulePolicy} from './check-dl31-catalogs.mjs';
import {sha} from './exposure-ledger-core.mjs';

const root=resolve(import.meta.dirname,'../..');
const readPinned=async(path,pin)=>{
  assert(/^[a-f0-9]{64}$/.test(pin),'dl31_source_pin_required');
  return (await bounded(resolve(root,path),32*1024*1024,pin)).data;
};

function compareH2(report,features,model,runtime) {
  const rows=new Map(report.ledger.map(row=>[row.matchId,row]));
  let comparisons=0,maxAbsoluteError=0;
  for (const feature of features.rows) {
    const ts=runtime.infer(model,'H2',feature.inputs);
    const python=rows.get(feature.matchId).predictions;
    for (const [actual,expected] of [[ts.rawProbability,python.H2_raw?.probability??null],
      [ts.calibratedProbability,python.H2_cal?.probability??null]]) {
      if (expected===null || actual===null) {assert.equal(actual,expected,'dl31_h2_missingness_mismatch');continue;}
      const error=Math.abs(actual-expected);
      assert(Number.isFinite(error) && error<=1e-12,'dl31_h2_probability_mismatch');
      maxAbsoluteError=Math.max(error,maxAbsoluteError);
      comparisons++;
    }
  }
  return {maps:features.rows.length,comparisons,maxAbsoluteError,tolerance:1e-12};
}

async function prepareScorer(bundleDir,bundleSha,binding) {
  const manifest=await readPinned(join(bundleDir,'manifest.json'),bundleSha);
  assert(typeof binding.syntheticOnly==='boolean' && manifest.syntheticOnly===binding.syntheticOnly,'dl31_execution_mode_changed');
  const bundle={};
  for (const name of ['cohort','features','labels']) {
    bundle[name]=await readPinned(join(bundleDir,name+'.json'),manifest.artifacts[name+'.json']);
    assert(bundle[name].syntheticOnly===binding.syntheticOnly,'dl31_execution_mode_changed');
  }
  const ref=manifest.parents.enrollment;
  const enrollment=await readPinned(join(ref.directory,'manifest.json'),ref.manifestSha256);
  const input=await readPinned(enrollment.sources.input.path,enrollment.sources.input.sha256);
  assert(input.registers.length===1 && /^dl31-owner-decision\/[a-f0-9]{64}\/draft\/[a-f0-9]{64}$/.test(input.registers[0].evidenceRef),
    'dl31_reviewed_register_required');
  const {policy,policySha256,proposalSha256}=await readDl31SchedulePolicy();
  const candidate=policy.candidate;
  const python=resolve(process.env.DL31_PARITY_PYTHON??(process.platform==='win32'?'.venv/Scripts/python.exe':'.venv/bin/python'));
  const runtimePath=resolve(process.env.DL31_PARITY_RUNTIME??'.tools/s304-conditional-score-runtime/player-hero-inference.mjs');
  const environment=JSON.parse(execFileSync(process.execPath,['tools/research/check-dl30-swiss-environment.mjs',
    python,candidate.artifactPath,runtimePath],{cwd:root,encoding:'utf8',timeout:120000}));
  const artifact=await readPinned(candidate.artifactPath,candidate.artifactSha256);
  const runtime=await import(pathToFileURL(runtimePath).href);
  const code={};
  for (const name of ['dl31_synthetic_score.py','conditional_future_evaluate.py','rehearse-dl31-score.mjs']) {
    code[name]=sha(await readFile(join(root,'tools/research',name)));
  }
  function runPython(args,clocks) {
    return JSON.parse(execFileSync(python,args,{
      cwd:join(root,'tools/research'),env:{...process.env,...environment.environment.threads,PYTHONIOENCODING:'utf-8'},
      input:JSON.stringify({bundle,artifact,clocks}),encoding:'utf8',timeout:180000,maxBuffer:32*1024*1024}));
  }
  function parity(report) {
    assert.equal(report.counts.verifiedProDenominator,binding.playedMapCount,'dl31_rehearsal_denominator_mismatch');
    return compareH2(report,report.scoringPerformed ? bundle.features : {rows:[]},artifact.models.H2,runtime);
  }
  function score(clocks) {
    assert(binding.syntheticOnly,'dl31_synthetic_bundle_required');
    const {simulatedSchedule,report}=runPython(['dl31_synthetic_score.py'],clocks);
    assert(report.syntheticOnly===true && report.deployable===false && report.activationAllowed===false,'dl31_rehearsal_only');
    const h2Parity=parity(report);
    return {format:'dl31-synthetic-score-rehearsal-v1',syntheticOnly:true,binding,review:input.registers[0].evidenceRef,
      policySha256,proposalSha256,code,environment,simulatedSchedule,h2Parity,report};
  }
  function journalReport() {
    const numbers=runPython(['-c',[
      'import json, sys',
      'from dl31_assessment_metrics import reduce_bundle',
      'payload = json.load(sys.stdin)',
      'print(json.dumps(reduce_bundle(payload["bundle"], payload["artifact"]), allow_nan=False))'
    ].join('\n')]);
    assert(['insufficient','negative','criteria_met'].includes(numbers.status),'dl31_numerical_status_invalid');
    const {syntheticOnly}=binding;
    const report={format:'conditional-future-evaluation-report-v1',syntheticOnly,basis:'conditional_reconstructed',
      counts:numbers.counts,sourceLedger:bundle.cohort.rows,independentTestCompleted:false,trainingPerformed:false,
      calibrationFittingPerformed:false,releaseGatePassed:false,activationAllowed:false,deployable:false,...numbers};
    if (numbers.status==='criteria_met') report.status=syntheticOnly?'positive_synthetic_only':'positive';
    const h2Parity=parity(report);
    if (!syntheticOnly) report.h2Parity=h2Parity;
    return report;
  }
  return {environmentSha256:environment.environmentSha256,candidateSha256:candidate.artifactSha256,score,journalReport};
}

export async function prepareDl31SyntheticScorer(bundleDir,bundleSha,binding) {
  assert(binding.syntheticOnly===true,'dl31_synthetic_bundle_required');
  return prepareScorer(bundleDir,bundleSha,binding);
}

export async function prepareDl31JournalScorer(bundleDir,bundleSha,verified) {
  assert(verified.bundleSha256===bundleSha && verified.status===(verified.syntheticOnly
    ? 'synthetic_inputs_verified':'registered_inputs_verified'),'dl31_verified_package_required');
  return prepareScorer(bundleDir,bundleSha,{syntheticOnly:verified.syntheticOnly,playedMapCount:verified.playedMaps});
}

async function main() {
  const [reportPath,reportSha,bundleDir,bundleSha,out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'dl31_rehearsal_arguments_required');
  const privateRoot=await realpath(join(root,'.tools')),directory=await realpath(resolve(dirname(out)));
  const rel=relative(privateRoot,directory);
  assert(!rel.startsWith('..') && !isAbsolute(rel),'dl31_private_output_required');
  const path=join(directory,basename(out));
  const binding=await verifyDl31EvaluationBundle(reportPath,reportSha,bundleDir,bundleSha);
  const scorer=await prepareDl31SyntheticScorer(bundleDir,bundleSha,binding);
  const result=scorer.score();
  const {report,h2Parity}=result;
  const bytes=Buffer.from(JSON.stringify(result,null,2)+'\n');
  await publishArchiveBytes(path,bytes);
  return {path,sha256:sha(bytes),status:report.status,counts:report.counts,coverage:report.coverage,h2Parity};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main().then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
    console.error(JSON.stringify({status:'rehearsal_failed',reason:/^[a-z0-9_]+$/.test(error.message)?error.message:'invalid_rehearsal_input_or_environment'}));
    process.exitCode=1;
  });
}
