import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {evaluationFixture} from '../fixtures/conditional-evaluation.mjs';
import {bindFixture} from '../fixtures/conditional-source-binding.mjs';
import {buildConditionalEvaluationBundle} from '../../tools/research/conditional-evaluation.mjs';
import {bindDl31EvaluationBundle} from '../../tools/research/verify-dl31-evaluation-bundle.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

function fixture(excluded=false) {
  const input = evaluationFixture();
  const playedMapIds = input.archive.targetMapIds;
  const seriesKey = input.featureInput.cases[0].target.seriesKey;
  const requiredExposure = {mapIds:excluded?[...playedMapIds]:[],seriesKeys:excluded?[seriesKey]:[]};
  for (const parent of [input.featureInput,input.enrollmentInput]) {
    parent.exposure = {...parent.exposure,...structuredClone(requiredExposure)};
  }
  const replayed = buildConditionalEvaluationBundle(input);
  const scope = {receiptSha256:sha('synthetic receipt'),reportSha256:sha('synthetic report'),
    leagueId:input.enrollmentInput.scope[0].leagueId,window:input.enrollmentInput.window,
    playedMapCount:playedMapIds.length,playedMapIds,requiredExposure,
    series:[{mapIds:playedMapIds,seriesKey,excludedWholeSeries:excluded}]};
  const {cohort,features,labels} = structuredClone(replayed);
  return {scope,bundle:{archive:input.archive,featureInput:input.featureInput,cohort,features,labels}};
}

test('binds replayed details, confirmed outcomes and early feature cutoffs for the same cohort',()=>{
  const {scope,bundle} = fixture();
  assert.equal(bundle.features.rows.length,2);
  assert(!JSON.stringify(bundle.features).includes('teamAWon'));
  const result = bindDl31EvaluationBundle(scope,bundle);
  assert.equal(result.status,'dl31_bundle_sources_bound');
  assert.equal(result.archivedPlayedMaps,2);
  assert.equal(result.playedMapsWithRawHttp,2);
  assert.equal(result.labelRows,2);
  assert.equal(result.featureRows,2);
  assert.equal(result.evaluationAllowed,false);
  assert.equal(result.scoringPerformed,false);
});

test('requires details for excluded cards without scoring or losing their denominator',()=>{
  const {scope,bundle} = fixture(true);
  const result = bindDl31EvaluationBundle(scope,bundle);
  assert.equal(result.playedMapCount,2);
  assert.equal(result.pairedMaps,0);
  bundle.archive.receipts = bundle.archive.receipts.filter(row=>row.matchId!==scope.playedMapIds[0]);
  assert.throws(()=>bindDl31EvaluationBundle(scope,bundle),/dl31_map_detail_receipt_missing/);
});

test('rejects late features, a label from another receipt, and erased slot exclusions',()=>{
  const {scope,bundle} = fixture();
  const feature = bundle.features.rows[0];
  feature.cutoffAtUs = String(BigInt(feature.cutoffAtUs)+1n);
  assert.throws(()=>bindDl31EvaluationBundle(scope,bundle),/dl31_bundle_feature_cutoff_mismatch/);
  const original = fixture();
  original.bundle.labels.rows[0].receiptId='999';
  assert.throws(()=>bindDl31EvaluationBundle(original.scope,original.bundle),/dl31_bundle_label_receipt_mismatch/);
  const excluded = fixture(true);
  excluded.bundle.featureInput.exposure.mapIds.pop();
  assert.throws(()=>bindDl31EvaluationBundle(excluded.scope,excluded.bundle),/dl31_bundle_missing_slot_exclusion/);
});

test('replays the file bundle and binds it to a pinned synthetic DL31 report',async t=>{
  const root = resolve(import.meta.dirname,'../..');
  const directory = await mkdtemp(join(root,'.tools','dl31-evaluation-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const base = evaluationFixture(), shift = 7*86400000;
  const shiftIso = value=>new Date(Date.parse(value)+shift).toISOString();
  function shiftTree(value,key='') {
    if (typeof value==='string') {
      if (key.endsWith('Us') && /^\d{15,}$/.test(value)) return String(BigInt(value)+BigInt(shift)*1000n);
      if (/^2027-01-\d\dT/.test(value)) return shiftIso(value);
    }
    if (Array.isArray(value)) return value.map(item=>shiftTree(item));
    if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,shiftTree(v,k)]));
    return value;
  }
  const input = shiftTree(base), archive = input.archive;
  const snapshot = '2027-02-03T00:00:00.000Z';
  const window = {fromAt:'2027-01-19T00:00:00.000Z',until:'2027-02-02T00:00:00.000Z'};
  const startUs = time=>String(BigInt(Date.parse(time))*1000n);
  archive.recordedAt=snapshot;
  const leagueRows = JSON.parse(archive.leagues.rawBody);
  archive.leagues.rawBody=JSON.stringify([...leagueRows,{leagueid:301,tier:'professional'}]);
  input.featureInput.window = {fromAtUs:startUs(window.fromAt),untilAtUs:startUs(window.until)};
  input.enrollmentInput.window=window;
  input.enrollmentInput.snapshotAt=snapshot;
  for (const receipt of archive.receipts) {
    const raw = JSON.parse(receipt.rawBody);
    receipt.rawBody=JSON.stringify({...raw,start_time:raw.start_time+shift/1000,
      leagueid:archive.targetMapIds.includes(receipt.matchId)?'300':'301'});
  }
  bindFixture({input:input.featureInput,archive});
  const targetIds = new Set(archive.targetMapIds);
  const page = input.enrollmentInput.pages[0];
  page.rawBody=JSON.stringify(archive.receipts.filter(row=>targetIds.has(row.matchId)).map(row=>JSON.parse(row.rawBody)));
  page.payloadSha256=sha(page.rawBody);
  const register = input.enrollmentInput.registers[0], official=JSON.parse(register.rawBody);
  official.series[0].completedAt=shiftIso(official.series[0].completedAt);
  register.rawBody=JSON.stringify(official);
  register.bodySha256=sha(register.rawBody);
  const write = async (name,value)=>{
    const file=join(directory,name), bytes=JSON.stringify(value);
    await writeFile(file,bytes,{flag:'wx'});
    return {path:file,sha256:sha(bytes)};
  };
  const run = (script,...args)=>JSON.parse(execFileSync(process.execPath,['tools/research/'+script,...args],
    {cwd:root,encoding:'utf8',timeout:120000,stdio:'pipe'}));
  const archived = await write('archive.json',archive);
  const refs = {};
  for (const [name,script,value] of [
    ['source','conditional-future-source-files.mjs',input.featureInput],
    ['enrollment','conditional-enrollment-files.mjs',input.enrollmentInput]
  ]) {
    const document = await write(name+'.json',value), out=join(directory,name);
    const receipt = run(script,'build',document.path,document.sha256,archived.path,archived.sha256,out);
    refs[name]={directory:out,manifestSha256:receipt.manifestSha256};
  }
  const spec = await write('spec.json',{format:'conditional-evaluation-files-input-v1',...refs});
  const out = join(directory,'bundle');
  const bundle = run('conditional-evaluation-files.mjs','build',spec.path,spec.sha256,out);
  const h = key=>sha('synthetic '+key);
  const report = await write('dl31-report.json',{format:'dl31-final-slot-reconciliation-v1',receiptSha256:h('receipt'),leagueId:'300',
    denominatorVerified:true,playedMapCount:2,missingStages:[],unregisteredPandaScoreMeetings:[],
    unboundValveNodes:[],unmatchedFirstArchiveMapIds:[],firstArchiveSha256:h('first'),valveManifestSha256:h('valve'),
    scheduleSha256:h('schedule'),finalManifestSha256:h('final'),
    exposure:{registeredSha256:h('registered'),shared:{inventorySha256:h('inventory'),revisions:[h('revision')]}},
    slots:[{slot:'synthetic',pandaScoreMeetingId:'41',bestOf:2,mapIds:archive.targetMapIds,valveNodeId:'555',
      openDotaSeriesId:'99',membershipConfirmed:true,technicalNoMaps:false,status:'bound_native_series',reasons:[]}],
    evaluationAllowed:false});
  const result = run('verify-dl31-evaluation-bundle.mjs',report.path,report.sha256,out,bundle.manifestSha256);
  assert.equal(result.status,'dl31_bundle_sources_bound');
  assert.equal(result.playedMapCount,2);
  assert.equal(result.pairedMaps,2);
  assert.equal(result.bundleSha256,bundle.manifestSha256);
  assert.equal(result.scoringPerformed,false);
  for (const [reportSha,bundleSha] of [[h('wrong report'),bundle.manifestSha256],[report.sha256,h('wrong bundle')]]) {
    assert.throws(()=>run('verify-dl31-evaluation-bundle.mjs',report.path,reportSha,out,bundleSha),
      error=>JSON.parse(error.stderr).reason==='discovery_file_sha_mismatch');
  }
});
