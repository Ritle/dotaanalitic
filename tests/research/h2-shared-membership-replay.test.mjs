import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, rmdir, unlink, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildSharedH2Membership, planSharedReservation} from '../../tools/research/dl30-h2-shared-membership.mjs';
import {prepareEnrollment,prepareFiles} from '../../tools/research/prepare-dl30-h2-enrollment.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));
const python = resolve(root,process.env.H2_TEST_PYTHON ??
  (process.platform==='win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'));
const empty = {mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
const time = '2026-12-11T03:01:00.000Z';
const iso = value=>new Date(Number(value/1000n)).toISOString();
const model = (featureOrder)=>({status:'fitted',intercept:0,featureOrder,
  coefficients:featureOrder.map(()=>1),calibration:{status:'fitted',temperature:1}});
const artifact = {models:{H1:model(['eloLogit']),H2:model(['eloLogit','observedHeroPracticeLog90Delta'])}};
const threads = {OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1',NUMEXPR_NUM_THREADS:'1',PYTHONHASHSEED:'42'};

test('verified synthetic series goes from shared membership to H2 evaluation and replays exactly',async()=>{
  execFileSync(process.execPath,['node_modules/typescript/bin/tsc','tools/research/conditional-future-holdout.mts',
    '--strict','--noUncheckedIndexedAccess','--skipLibCheck','--target','ES2022','--module','NodeNext',
    '--moduleResolution','NodeNext','--typeRoots','packages/db/node_modules/@types','--outDir','.tools/s304-future-runtime'],
    {cwd:root,timeout:60000});
  const {evaluatorFixture} = await import('../fixtures/conditional-evaluator.mjs');
  const {bindFixture} = await import('../fixtures/conditional-source-binding.mjs');
  const {day,T} = await import('../fixtures/conditional-future-holdout.mjs');
  const {editPage} = await import('../fixtures/conditional-enrollment.mjs');
  const {bindConditionalFutureSources} = await import('../../tools/research/conditional-future-source-binding.mjs');
  const {buildConditionalEvaluationBundle} = await import('../../tools/research/conditional-evaluation.mjs');

  const prepare = async (withExcludedHistory=false,incompleteDraft=false)=>{
    const {schedule,...fixture} = evaluatorFixture();
    const {archive,featureInput,enrollmentInput} = fixture;
    const [opening,second] = featureInput.cases;
    const openingReceipt = archive.receipts.find(receipt=>receipt.matchId===opening.target.matchId);
    const secondReceipt = archive.receipts.find(receipt=>receipt.matchId===second.target.matchId);
    if (incompleteDraft) {
      const body = JSON.parse(secondReceipt.rawBody);
      body.players[0].hero_id = null;
      secondReceipt.rawBody = JSON.stringify(body);
    }

    // The target archive already carries the first map. Also put that earlier sibling
    // in the declared history, plus another pro map finishing exactly at the second cutoff.
    const equalityId = '9007199254741150';
    if (withExcludedHistory) {
      const body = JSON.parse(openingReceipt.rawBody);
      const rawBody = JSON.stringify({...body,match_id:equalityId,series_id:'251',leagueid:'301',
        start_time:Number((T+day)/1000000n)-3600});
      archive.receipts.push({...openingReceipt,matchId:equalityId,receiptId:'250',endpoint:'/matches/'+equalityId,rawBody});
      const leagues = JSON.parse(archive.leagues.rawBody);
      leagues.push({leagueid:301,name:'Synthetic history event',tier:'professional'});
      archive.leagues.rawBody = JSON.stringify(leagues);
      archive.historyMapIds.push(openingReceipt.matchId,equalityId);
      for (const entry of featureInput.cases) {
        const ids = archive.historyMapIds.filter(id=>id!==entry.target.matchId);
        for (const name of ['history','heroHistory']) entry[name].maps = ids.map(matchId=>({matchId}));
      }
    }
    bindFixture({input:featureInput,archive});

    const data = planSharedReservation(Date.parse(time),empty,empty,{});
    const receipt = {data,storedAt:time,sha256:sha(JSON.stringify(data))};
    const membership = buildSharedH2Membership(receipt,[{slot:data.slots[0],status:'no_forecast',
      h2Membership:{seriesId:'99',firstMapAt:iso(T),maps:[openingReceipt,secondReceipt].map(({matchId,receiptId})=>({matchId,receiptId}))}}],empty);
    editPage({input:enrollmentInput},rows=>rows.splice(0,rows.length,
      ...[openingReceipt,secondReceipt].map(r=>JSON.parse(r.rawBody))));
    delete enrollmentInput.preparedTargetIds;
    fixture.enrollmentInput = await prepareEnrollment(membership,archive,enrollmentInput);
    const holdout = bindConditionalFutureSources(featureInput,archive).features;
    const {cohort,features,labels} = buildConditionalEvaluationBundle(fixture);
    return {membership,archive,template:enrollmentInput,holdout,equalityId,input:{bundle:{cohort,features,labels},artifact,schedule}};
  };

  const baseline = await prepare();
  const full = await prepare(true);
  const [first,second] = full.holdout.rows;
  assert.deepEqual(baseline.input.bundle.features.rows.map(row=>row.inputs),
    full.input.bundle.features.rows.map(row=>row.inputs));
  assert.deepEqual(second.feature.mapLedger.find(row=>row.matchId===first.matchId).reasons,['TARGET_SERIES_EXCLUDED']);
  for (const row of [first,second]) {
    assert.deepEqual(row.feature.mapLedger.find(map=>map.matchId===full.equalityId).reasons,['HISTORY_NOT_STRICTLY_EARLIER']);
    assert.equal(row.feature.eloSnapshot.history.usedMatchIds.length,6);
  }
  const partial = await prepare(true,true);
  assert.deepEqual(partial.input.bundle.cohort.counts,{knownPossibleMaps:2,verifiedProDenominator:2,pairedMaps:0,pairedSeries:0,verifiedLabels:2});
  assert(partial.input.bundle.cohort.rows[1].reasons.includes('TARGET_HEROES_INCOMPLETE_OR_DUPLICATE'));
  assert(partial.input.bundle.cohort.rows.every(row=>row.reasons.includes('SERIES_HAS_UNAVAILABLE_MEMBER')));
  const replay = await prepare(true);
  assert.deepEqual(replay,full);

  const scratch = await mkdtemp(join(root,'.tools/h2-membership-replay-'));
  const files = [];
  try {
    const args = [];
    for (const name of ['membership','archive','template']) {
      const path = join(scratch,name+'.json'), bytes = JSON.stringify(full[name]);
      await writeFile(path,bytes);
      files.push(path);
      args.push(path,sha(bytes));
    }
    const output = join(scratch,'prepared.json');
    args.push(output);
    const receipt = JSON.parse(execFileSync(process.execPath,['tools/research/prepare-dl30-h2-enrollment.mjs',...args],
      {cwd:root,encoding:'utf8',timeout:120000}));
    files.push(output);
    assert.deepEqual(await prepareFiles(args),receipt);
    const saved = await readFile(output);
    assert.equal(sha(saved),receipt.sha256);
    assert.deepEqual(JSON.parse(saved).preparedTargetIds,full.membership.mapIds);
    assert.equal(receipt.maps,2);
    assert(receipt.pendingSlots.length>0);
    await writeFile(args[0],' ','utf8');
    await assert.rejects(prepareFiles(args),/sha_mismatch/);
    const missing = structuredClone(full.archive);
    missing.targetMapIds.pop();
    await assert.rejects(prepareEnrollment(full.membership,missing,full.template),/archive_target_scope_mismatch/);
    const wrong = structuredClone(full.membership);
    wrong.rows.find(row=>row.status==='enrolled_for_h2').maps[0].receiptId='7000';
    await assert.rejects(prepareEnrollment(wrong,full.archive,full.template),/outcome_receipt_mismatch/);
    const score = async (input,name)=>{
      const path = join(scratch,name+'.json');
      await writeFile(path,JSON.stringify(input),{flag:'wx'});
      files.push(path);
      return execFileSync(python,['tools/research/conditional_future_evaluate.py','evaluate',path],
        {cwd:root,encoding:'utf8',env:{...process.env,...threads},timeout:60000});
    };
    const fullBytes = await score(full.input,'full');
    assert.equal(fullBytes,await score(replay.input,'repeat'));
    const report = JSON.parse(fullBytes);
    assert.equal(report.status,'insufficient');
    assert.equal(report.scoringPerformed,true);
    assert.equal(report.activationAllowed,false);
    assert.equal(report.deployable,false);
    assert.equal(report.counts.pairedSeries,1);
    assert.deepEqual(report.pairedMapIds,full.membership.mapIds);
    assert.equal(report.ledger.every(row=>row.predictions.H2_cal!==null),true);
    const partialBytes = await score(partial.input,'incomplete');
    const incomplete = JSON.parse(partialBytes);
    assert.equal(incomplete.status,'insufficient');
    assert.equal(incomplete.scoringPerformed,false);
    assert.equal(incomplete.counts.verifiedProDenominator,2);
    assert.deepEqual(incomplete.pairedMapIds,[]);
    console.log(JSON.stringify({full:{counts:report.counts,sha256:sha(fullBytes),dataReasons:report.dataReasons},
      incomplete:{counts:incomplete.counts,sha256:sha(partialBytes),dataReasons:incomplete.dataReasons}}));
  } finally {
    for (const path of files) await unlink(path);
    await rmdir(scratch);
  }
});
