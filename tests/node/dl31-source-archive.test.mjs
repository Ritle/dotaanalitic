import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {assembleDl31SourceArchive,projectDl31Detail} from '../../tools/research/build-dl31-source-archive.mjs';
import {readDl31DetailScope} from '../../tools/research/capture-dl31-map-details.mjs';
import {dl31MeasuredManifest} from '../../tools/research/prepare-dl31-registration.mjs';
import policy from '../../tools/research/player-hero-conditional-future-policy.json' with {type:'json'};
import {captureSyntheticDetails} from '../fixtures/dl31-detail-capture.mjs';
import {captureDl31FinalLeaguePage} from '../../tools/research/capture-dl31-final-league-page.mjs';
import {readDl31FirstArchive} from '../../tools/research/verify-dl31-first-archive.mjs';
import {bindConditionalFutureSources} from '../../tools/research/conditional-future-source-binding.mjs';
import {buildDl31FeatureInput} from '../../tools/research/prepare-dl31-feature-input.mjs';
import {buildDl31EnrollmentInput} from '../../tools/research/prepare-dl31-enrollment-input.mjs';
import {buildConditionalEvaluationBundle} from '../../tools/research/conditional-evaluation.mjs';
import {bindDl31EvaluationBundle} from '../../tools/research/verify-dl31-evaluation-bundle.mjs';
import {prepareDl31EvaluationScope} from '../../tools/research/prepare-dl31-evaluation-scope.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {bindFixture,sourceFixture} from '../fixtures/conditional-source-binding.mjs';

const root = resolve(import.meta.dirname,'../..');
const capturedAt = '2027-02-03T00:00:00.000Z';
const digest = name => sha('test '+name);
const us = at=>String(BigInt(Date.parse(at))*1000n);
const excludedId = '9007199254741101';

function fixture() {
  const {input,archive} = sourceFixture();
  const {targetMapIds} = archive;
  const report = {format:'dl31-final-slot-reconciliation-v1',receiptSha256:digest('receipt'),leagueId:'300',
    missingStages:[],unregisteredPandaScoreMeetings:[],unboundValveNodes:[],unmatchedFirstArchiveMapIds:[],
    denominatorVerified:true,playedMapCount:3,firstArchiveSha256:digest('first'),valveManifestSha256:digest('valve'),
    scheduleSha256:digest('schedule'),finalManifestSha256:digest('final'),
    exposure:{registeredSha256:digest('registered'),shared:{inventorySha256:digest('inventory'),revisions:[digest('shared')]}},
    slots:[
      {slot:'group',pandaScoreMeetingId:'41',bestOf:2,mapIds:targetMapIds,valveNodeId:'555',openDotaSeriesId:'99',
        membershipConfirmed:true,technicalNoMaps:false,status:'bound_native_series',reasons:[]},
      {slot:'final',pandaScoreMeetingId:'42',bestOf:1,mapIds:[excludedId],valveNodeId:'556',openDotaSeriesId:'100',
        membershipConfirmed:true,technicalNoMaps:false,status:'excluded_whole_series',reasons:[]}
    ],evaluationAllowed:false};
  const reportText = JSON.stringify(report);
  const scope = prepareDl31EvaluationScope(report,sha(reportText));
  const details = targetMapIds.map((matchId,index)=>{
    const raw = JSON.parse(archive.receipts.find(row=>row.matchId===matchId).rawBody);
    return {...raw,start_time:Date.parse('2027-01-20T01:00:00.000Z')/1000+index*4000,
      chat:[{text:'fixture-only text'}],picks_bans:[{is_pick:true,hero_id:1,team:0,order:0}]};
  });
  details.push({...details[0],match_id:excludedId,series_id:'100'});
  const rawDetails = details.map(raw=>{
    const rawBody = JSON.stringify(raw,null,2)+'\n', matchId = raw.match_id;
    return {matchId,rawBody,observedAt:capturedAt,source:{provider:'opendota',adapterVersion:'opendota-provider-v2',
      endpoint:'/matches/'+matchId,fetchedAt:capturedAt,knownAt:null,payloadSha256:sha(rawBody)}};
  });
  const history = {...archive,targetMapIds:[],receipts:archive.receipts.filter(row=>!targetMapIds.includes(row.matchId))};
  const leagueBody = JSON.stringify([{leagueid:300,tier:'professional'},{leagueid:301,tier:'professional'}]);
  history.leagues = {...history.leagues,rawBody:leagueBody,bodySha256:sha(leagueBody)};
  for (const receipt of history.receipts) updateReceipt(receipt,{leagueid:'301'});
  history.receipts[0].receiptId='9223372036854775807';
  return {input,report,reportText,scope,rawDetails,history,details:rawDetails.map(projectDl31Detail)};
}

function updateReceipt(receipt,change) {
  const rawBody = JSON.stringify({...JSON.parse(receipt.rawBody),...change});
  Object.assign(receipt,{rawBody,bodySha256:sha(rawBody),originalPayloadSha256:sha(rawBody)});
}

test('preserves the full detail inventory and assembles source-bound projections for whole eligible series',async()=>{
  const {input,scope,history,details,rawDetails} = fixture();
  const midEvent = history.receipts[0];
  updateReceipt(midEvent,{start_time:Date.parse('2027-01-20T00:59:00.000Z')/1000,duration:60});
  midEvent.fetchedAt=capturedAt;
  history.recordedAt=capturedAt;
  const {archive,targets} = await assembleDl31SourceArchive(scope,history,details,capturedAt,digest('parents'));
  assert.deepEqual(archive.targetMapIds,scope.candidatesForFeaturePreparation);
  assert.deepEqual(archive.historyMapIds,history.historyMapIds);
  assert.equal(archive.receipts.length,history.receipts.length+3);
  assert.equal(new Set(archive.receipts.map(row=>row.receiptId)).size,archive.receipts.length);
  assert.equal(archive.syntheticOnly,true);
  const [detail] = archive.receipts.filter(row=>archive.targetMapIds.includes(row.matchId));
  assert.equal(detail.kind,'stored_projection');
  assert.equal(detail.originalPayloadSha256,sha(rawDetails[0].rawBody));
  assert.notEqual(detail.originalPayloadSha256,detail.bodySha256);
  assert(!Object.hasOwn(JSON.parse(detail.rawBody),'chat'));
  assert.deepEqual(JSON.parse(detail.rawBody).picks_bans,JSON.parse(rawDetails[0].rawBody).picks_bans);
  assert.deepEqual(targets.find(row=>row.matchId===excludedId).reasons,['DL31_SERIES_EXCLUDED']);

  const {fromAt,until} = scope.window;
  input.window={fromAtUs:us(fromAt),untilAtUs:us(until)};
  input.series[0].completedAtUs=us('2027-01-20T04:00:00.000Z');
  for (const item of input.cases) item.heroHistory.toAtUs=us(capturedAt);
  bindFixture({input,archive});
  const bound = bindConditionalFutureSources(input,archive);
  assert.equal(bound.sourceLedger.rows.filter(row=>row.status==='source_bound').length,2);
  assert.equal(bound.labels.rows.length,2);
  assert(bound.features.rows.every(row=>row.pairedEligible && row.inputs!==null));
  assert(bound.features.rows[0].feature.mapLedger.find(row=>row.matchId===midEvent.matchId)
    .reasons.includes('HISTORY_NOT_STRICTLY_EARLIER'));
  assert(!bound.features.rows[1].feature.mapLedger.find(row=>row.matchId===midEvent.matchId)
    .reasons.includes('HISTORY_NOT_STRICTLY_EARLIER'));
  assert.equal(bound.labels.rows[0].receiptKind,'stored_projection');
  const generated = buildDl31FeatureInput(scope,archive,{warmupFromAtUs:input.cases[0].history.warmupFromAtUs,
    identityRevision:'1'},scope.requiredExposure);
  const calculated = bindConditionalFutureSources(generated,archive);
  assert.deepEqual(calculated.features.rows.map(r=>r.inputs),bound.features.rows.map(r=>r.inputs));
  assert.equal(calculated.features.denominator,3);
  assert.deepEqual(calculated.features.missingTargetIds,[excludedId]);
  assert.equal(calculated.features.pairedMaps,2);
  const [first,second] = calculated.features.rows;
  assert(!first.feature.eloSnapshot.history.usedMatchIds.includes(midEvent.matchId));
  assert(second.feature.eloSnapshot.history.usedMatchIds.includes(midEvent.matchId));
  assert(!generated.history.maps.some(r=>scope.playedMapIds.includes(r.matchId)));
  assert.throws(()=>buildDl31FeatureInput(scope,archive,{identityRevision:'1',warmupFromAtUs:'0'},
    {...scope.requiredExposure,mapIds:[first.matchId]}),/dl31_features_exposure_conflict/);
  assert(!JSON.stringify(bound.features).includes('teamAWon'));
});

test('preserves all played maps and blocks siblings when a player identity cannot be verified',async()=>{
  const {scope,history,details,rawDetails} = fixture();
  const broken = rawDetails[0], body = JSON.parse(broken.rawBody);
  body.players[0].account_id='551';
  broken.rawBody=JSON.stringify(body);
  broken.source.payloadSha256=sha(broken.rawBody);
  details[0]=projectDl31Detail(broken);
  const result = await assembleDl31SourceArchive(scope,history,details,capturedAt,digest('parents'));
  assert.deepEqual(result.archive.targetMapIds,[]);
  assert.equal(result.archive.receipts.length,history.receipts.length+3);
  assert(result.targets[0].reasons.includes('PLAYER_IDENTITY_UNVERIFIED'));
  assert.deepEqual(result.targets[1].reasons,['DL31_SERIES_MEMBER_SOURCE_UNAVAILABLE']);
  assert(result.targets.filter(row=>row.matchId!==excludedId)
    .every(row=>row.reasons.includes('DL31_SERIES_MEMBER_SOURCE_UNAVAILABLE')));
});

test('rejects history completed exactly at the latest target start, target series, and undeclared history',async()=>{
  const {scope,history,details} = fixture();
  const late = structuredClone(history), lateRow = late.receipts[0];
  const cutoff = Math.max(...details.map(row=>JSON.parse(row.receipt.rawBody).start_time));
  updateReceipt(lateRow,{start_time:cutoff-1,duration:1});
  lateRow.fetchedAt=capturedAt;
  late.recordedAt=capturedAt;
  await assert.rejects(assembleDl31SourceArchive(scope,late,details,capturedAt,digest('parents')),
    /dl31_source_history_not_before_any_target/);

  const overlap = structuredClone(history);
  updateReceipt(overlap.receipts[0],{series_id:'99'});
  await assert.rejects(assembleDl31SourceArchive(scope,overlap,details,capturedAt,digest('parents')),
    /dl31_source_target_series_in_history/);
  history.historyMapIds.pop();
  await assert.rejects(assembleDl31SourceArchive(scope,history,details,capturedAt,digest('parents')),
    /dl31_source_history_receipt_universe_mismatch/);
});

test('refuses to infer one eligible series from a native ID claimed by two slots',async()=>{
  const {scope,history,details,rawDetails} = fixture();
  for (const slot of scope.series) slot.seriesKey=null;
  const conflicting = rawDetails.at(-1);
  conflicting.rawBody=JSON.stringify({...JSON.parse(conflicting.rawBody),series_id:'99'});
  conflicting.source.payloadSha256=sha(conflicting.rawBody);
  details[2]=projectDl31Detail(conflicting);
  const result = await assembleDl31SourceArchive(scope,history,details,capturedAt,digest('parents'));
  assert.deepEqual(result.archive.targetMapIds,[]);
  assert.equal(result.targets.length,3);
  assert(result.targets.every(row=>row.reasons.includes('DL31_NATIVE_SERIES_UNCONFIRMED')));
});

function enrollmentSources(f,manifest) {
  const maps=f.rawDetails.map(r=>JSON.parse(r.rawBody));
  // These fixture meeting IDs and the clock are fixed before any map details are used.
  const firstScheduledAt='2027-01-20T01:00:00.000Z';
  const registeredAt=process.env.DL31_TEST_SQL_SLOTS==='1'?'2027-01-20T00:59:59.999Z':'2027-01-18T00:00:00.000Z';
  const reviewed={format:'dl31-owner-review-v2',scheduleCheckedAt:'2027-01-17T00:00:00.000Z',
    firstScheduledAt,openDotaLeagueId:'300',scheduleSha256:f.report.scheduleSha256,
    exclusionUnionSha256:f.report.exposure.registeredSha256,manifest,plannedSeries:3,
    slots:[{slot:'group',matchId:'41'},{slot:'final',matchId:'42'},{slot:'technical',matchId:'43'}]};
  const inventory={mapIds:[excludedId],openDotaSeriesIds:['100'],pandaScoreMeetingIds:[]};
  if (process.env.DL31_TEST_SQL_SLOTS==='1') {
    // The SQL registrar requires 25 scheduled slots. Administrative slots add no played maps.
    for (let id=44;id<=65;id++) reviewed.slots.push({slot:'technical-'+id,matchId:String(id)});
    reviewed.slots=reviewed.slots.map(slot=>({...slot,teamsPending:false}));
    Object.assign(reviewed,{plannedSeries:reviewed.slots.length,plannedMaps:{min:50,max:75},pandaScoreEditionId:'200',
      exclusionUnionSha256:sha(JSON.stringify(inventory)),registryRevisions:[digest('shared')],
      pcReviews:Object.fromEntries(['local','peer'].map(key=>[key,{sha256:digest(key),capturedAt:reviewed.scheduleCheckedAt}]))});
    reviewed.manifest={...manifest,privateSha:digest('private')};
  }
  const registration={registeredAt,evidence:reviewed,receiptSha256:sha(JSON.stringify(reviewed)),
    ...(process.env.DL31_TEST_SQL_SLOTS==='1' && {inventory})};
  const firstBody=JSON.stringify([maps[0]]), observedAt='2027-01-20T02:05:00.000Z';
  const first={format:'dl31-first-archive-v1',registrationSha256:registration.receiptSha256,
    operationId:'00000000-0000-4000-8000-000000000001',leagueId:'300',endpoint:'/leagues/300/matches',
    registeredAt,firstScheduledAt,
    reservedAt:observedAt,observedAt,httpStatus:200,validationCode:null,bodySha256:sha(firstBody),bodyBytes:Buffer.byteLength(firstBody)};
  const technicalSlots=reviewed.slots.slice(2).map(({slot,matchId})=>({slot,pandaScoreMeetingId:matchId,bestOf:3,mapIds:[],
    valveNodeId:null,openDotaSeriesId:null,membershipConfirmed:false,technicalNoMaps:true,status:'technical_no_maps',reasons:[]}));
  const report={...f.report,receiptSha256:registration.receiptSha256,firstArchiveSha256:sha(JSON.stringify(first)),
    exposure:{...f.report.exposure,registeredSha256:reviewed.exclusionUnionSha256},slots:[...f.report.slots,...technicalSlots]};
  for (const slot of report.slots) {
    slot.pandaMapTimes=slot.mapIds.map(mapId=>{
      const m=maps.find(row=>row.match_id===mapId);
      const difference=mapId===maps[1].match_id?30:0;
      return {mapId,startedAt:new Date(m.start_time*1000).toISOString(),
        completedAt:new Date((m.start_time+m.duration-difference)*1000).toISOString()};
    });
  }
  const rawBody=JSON.stringify(maps);
  const native={format:'reviewed-native-event-register-v1',editionKey:'DreamLeague Season 31',leagueId:'300',
    stage:'main_event',closed:true,series:['99','100'].map(nativeSeriesId=>{
      const members=maps.filter(m=>m.series_id===nativeSeriesId);
      return {nativeSeriesId,state:'finished',mapIds:members.map(m=>m.match_id),
        completedAt:new Date(Math.max(...members.map(m=>m.start_time+m.duration))*1000).toISOString()};
    })};
  const register=JSON.stringify(native);
  return {registration,report,first,firstBody,evidence:{format:'dl31-enrollment-evidence-v1',syntheticOnly:true,
    reportSha256:sha(JSON.stringify(report)),pages:[{status:'captured',sequence:1,endpoint:first.endpoint,
      fetchedAt:capturedAt,payloadSha256:sha(rawBody),rawBody}],
    register:{evidenceRef:'synthetic-reviewed-native-register',reviewedAt:capturedAt,bodySha256:sha(register),rawBody:register}}};
}

test('CLI replays a pinned collection and history archive, then detects a changed parent',async t=>{
  const dir = await mkdtemp(join(root,'.tools','dl31-source-test-'));
  let retained=false;
  t.after(async()=>{if (!retained) await rm(dir,{recursive:true,force:true});});
  const f = fixture();
  const measure=process.env.DL31_REHEARSE_ADMISSION==='1';
  const manifest=measure?await dl31MeasuredManifest(resolve(root,policy.candidate.artifactPath)):
    {policySha256:digest('policy'),proposalSha256:digest('proposal')};
  const {registration,report,first,firstBody,evidence}=enrollmentSources(f,manifest);
  const registrationOptions={...manifest,readRegistration:async()=>registration};
  const reportText=JSON.stringify(report);
  const reportPath = join(dir,'report.json'), historyPath = join(dir,'history.json');
  const collectionDir = join(dir,'collection'), output = join(dir,'assembly');
  await writeFile(reportPath,reportText);
  const basis = {identityRevision:'1',warmupFromAtUs:f.input.cases[0].history.warmupFromAtUs};
  f.history.provenance.sourceSha256=sha(JSON.stringify(basis)+'\n');
  const historyText = JSON.stringify(f.history);
  await writeFile(historyPath,historyText);
  const historyManifest = JSON.stringify({format:'dl31-pc2-history-manifest-v1',archiveSha256:sha(historyText),basis});
  await writeFile(join(dir,'manifest.json'),historyManifest);
  const scope = await readDl31DetailScope(reportPath,sha(reportText));
  const capture = await captureSyntheticDetails(scope,collectionDir,report,f.rawDetails,capturedAt,registrationOptions);
  const run = (...args)=>spawnSync(process.execPath,['tools/research/build-dl31-source-archive.mjs',...args],
    {cwd:root,encoding:'utf8',timeout:60000});
  const created = run('build',reportPath,scope.reportSha256,collectionDir,capture.manifestSha256,
    historyPath,sha(historyText),output);
  assert.equal(created.status,0,created.stderr);
  const result = JSON.parse(created.stdout);
  assert.equal(result.playedMaps,3);
  assert.equal(result.preparedMaps,2);
  assert.equal(result.archiveSha256,sha(await readFile(join(output,'archive.json'))));
  const verified = run('verify',output,result.manifestSha256);
  assert.equal(verified.status,0,verified.stderr);
  assert.equal(JSON.parse(verified.stdout).archiveSha256,result.archiveSha256);
  const inputPath = join(dir,'features-input.json');
  const generated = run('features',output,result.manifestSha256,sha(historyManifest),inputPath);
  assert.equal(generated.status,0,generated.stderr);
  const bytes = await readFile(inputPath);
  assert.equal(sha(bytes),JSON.parse(generated.stdout).sha256);
  const archive = JSON.parse(await readFile(join(output,'archive.json'),'utf8'));
  assert.equal(bindConditionalFutureSources(JSON.parse(bytes),archive).features.pairedMaps,2);
  const firstDir=join(dir,'first'),evidencePath=join(dir,'evidence.json'),enrollmentPath=join(dir,'enrollment.json');
  await mkdir(firstDir);
  await writeFile(join(firstDir,'archive.json'),JSON.stringify(first));
  await writeFile(join(firstDir,'response.json'),firstBody);
  const finalDir=join(dir,'final-league');
  const firstArchive=await readDl31FirstArchive(firstDir,scope.sourceSha256.firstArchive);
  const capturePage=(directory,body)=>captureDl31FinalLeaguePage(scope,firstArchive,directory,
    {...registrationOptions,readTime:async()=>capturedAt,readFirstResponse:async()=>first,
      budget:{claim:async()=>({allowed:true}),observe:async()=>{}},fetcher:async()=>new Response(body)});
  const finalPage=await capturePage(finalDir,evidence.pages[0].rawBody);
  assert.equal(finalPage.status,'final_league_page_saved');
  assert.deepEqual(finalPage.page,evidence.pages[0]);
  const draftCommand=spawnSync(process.execPath,['tools/research/prepare-dl31-series-register-draft.mjs',reportPath,scope.reportSha256,
    collectionDir,capture.manifestSha256,'--synthetic'],{cwd:root,encoding:'utf8',timeout:30000});
  assert.equal(draftCommand.status,0,draftCommand.stderr);
  const savedDraft=JSON.parse(draftCommand.stdout),draftBytes=await readFile(savedDraft.path);
  const decisionPath=join(dir,'synthetic-owner-decision.json');
  const decisionBytes=JSON.stringify({format:'dl31-series-register-owner-decision-v1',decision:'approve_for_enrollment',
    syntheticOnly:true,draftSha256:savedDraft.sha256,reviewedAt:capturedAt,useOpenDotaTimesForMapIds:[f.rawDetails[1].matchId]});
  await writeFile(decisionPath,decisionBytes);
  const {register:expectedRegister,...rest}=evidence;
  const linkedEvidence=JSON.stringify({...rest,pages:[],finalLeaguePage:{path:join(finalDir,'archive.json'),sha256:finalPage.archiveSha256},
    registerReview:{draftPath:savedDraft.path,decisionPath,decisionSha256:sha(decisionBytes)}});
  await writeFile(evidencePath,linkedEvidence);
  const enroll=run('enrollment',output,result.manifestSha256,sha(historyManifest),firstDir,
    evidencePath,sha(linkedEvidence),enrollmentPath);
  assert.equal(enroll.status,0,enroll.stderr);
  const tamperPath=join(dir,'tampered-enrollment.json');
  const rejectedAfterChange=()=>run('enrollment',output,result.manifestSha256,sha(historyManifest),firstDir,
    evidencePath,sha(linkedEvidence),tamperPath);
  await writeFile(savedDraft.path,Buffer.concat([draftBytes,Buffer.from(' ')]));
  assert.equal(JSON.parse(rejectedAfterChange().stderr).reason,'discovery_file_sha_mismatch');
  await writeFile(savedDraft.path,draftBytes);
  await writeFile(decisionPath,decisionBytes+' ');
  assert.equal(JSON.parse(rejectedAfterChange().stderr).reason,'discovery_file_sha_mismatch');
  await assert.rejects(readFile(tamperPath),{code:'ENOENT'});
  await writeFile(decisionPath,decisionBytes);
  const partialDir=join(dir,'synthetic-incomplete'),partial=await capturePage(partialDir,'[]');
  const partialEvidence=JSON.stringify({...evidence,pages:[],finalLeaguePage:{path:join(partialDir,'archive.json'),sha256:partial.archiveSha256}});
  const partialPath=join(dir,'incomplete-evidence.json');
  await writeFile(partialPath,partialEvidence);
  const rejected=run('enrollment',output,result.manifestSha256,sha(historyManifest),firstDir,
    partialPath,sha(partialEvidence),join(dir,'incomplete-enrollment.json'));
  assert.equal(rejected.status,1);
  assert.equal(JSON.parse(rejected.stderr).reason,'dl31_enrollment_final_page_unavailable');
  const enrollmentBytes=await readFile(enrollmentPath);
  assert.equal(JSON.parse(enroll.stdout).sha256,sha(enrollmentBytes));
  const enrollmentInput=JSON.parse(enrollmentBytes),featureInput=JSON.parse(bytes);
  assert.deepEqual(JSON.parse(enrollmentInput.registers[0].rawBody),JSON.parse(expectedRegister.rawBody));
  assert.equal(enrollmentInput.registers[0].evidenceRef,'dl31-owner-decision/'+sha(decisionBytes)+'/draft/'+savedDraft.sha256);
  const artifacts=buildConditionalEvaluationBundle({enrollmentInput,featureInput,archive,requiredExposure:featureInput.exposure});
  const summary=bindDl31EvaluationBundle(scope,{archive,featureInput,...artifacts});
  assert.deepEqual(summary.technicalSlots,registration.evidence.slots.slice(2).map(({slot,matchId})=>({slot,pandaScoreMeetingId:matchId})));
  assert.equal(summary.excludedPlayedMaps,1);
  assert.equal(summary.playedMapCount,3);
  assert.equal(summary.pairedMaps,2);
  assert.equal(summary.pairedCoverage,2/3);
  assert(artifacts.cohort.rows.find(r=>r.matchId===excludedId).inDenominator);
  assert(!artifacts.cohort.pairedMapIds.includes(excludedId));
  const command=(name,...args)=>{
    const execution=spawnSync(process.execPath,['tools/research/'+name,...args],{cwd:root,encoding:'utf8',timeout:120000});
    assert.equal(execution.status,0,execution.stderr);
    return JSON.parse(execution.stdout);
  };
  const refs={};
  for (const [name,script,file,hash] of [
    ['source','conditional-future-source-files.mjs',inputPath,sha(bytes)],
    ['enrollment','conditional-enrollment-files.mjs',enrollmentPath,sha(enrollmentBytes)]]) {
    const directory=join(dir,name+'-files');
    const receipt=command(script,'build',file,hash,join(output,'archive.json'),result.archiveSha256,directory);
    refs[name]={directory,manifestSha256:receipt.manifestSha256};
  }
  const spec=JSON.stringify({format:'conditional-evaluation-files-input-v1',...refs});
  const specPath=join(dir,'bundle-input.json'), bundleDir=join(dir,'bundle');
  await writeFile(specPath,spec);
  const bundle=command('conditional-evaluation-files.mjs','build',specPath,sha(spec),bundleDir);
  const replay=command('verify-dl31-evaluation-bundle.mjs',reportPath,scope.reportSha256,bundleDir,bundle.manifestSha256);
  assert.equal(replay.pairedCoverage,summary.pairedCoverage);
  assert.deepEqual(replay.technicalSlots,summary.technicalSlots);
  assert.equal(replay.excludedPlayedMaps,summary.excludedPlayedMaps);
  if (measure) {
    const manifestFile=join(bundleDir,'manifest.json'),original=await readFile(manifestFile);
    const relabeled=JSON.parse(original);
    relabeled.syntheticOnly=false;
    relabeled.requiredExposure.applied=true;
    const relabeledBytes=JSON.stringify(relabeled,null,2)+'\n';
    await writeFile(manifestFile,relabeledBytes);
    try {
      const replay=spawnSync(process.execPath,['tools/research/verify-dl31-evaluation-bundle.mjs',
        reportPath,scope.reportSha256,bundleDir,sha(relabeledBytes)],{cwd:root,encoding:'utf8',timeout:180000});
      assert.equal(replay.status,1,replay.stderr);
      assert.equal(JSON.parse(replay.stderr).status,'evaluation_bundle_blocked');
    } finally { await writeFile(manifestFile,original); }
    const receipt=JSON.stringify({format:'dl31-synthetic-receipt-v1',syntheticOnly:true,registration});
    const receiptFile=join(dir,'synthetic-receipt.json'),deadline='2027-02-09T00:00:00.000Z';
    await writeFile(receiptFile,receipt);
    const inspect=(at,reportFile,reportHash,packageDir,packageHash)=>spawnSync(process.execPath,[
      'tools/research/check-dl31-assessment.mjs','rehearse',receiptFile,sha(receipt),at,reportFile,reportHash,packageDir,packageHash
    ],{cwd:root,encoding:'utf8',timeout:180000});
    const early=inspect('2027-02-08T23:59:59.999Z','unread-report','unused','unread-bundle','unused');
    assert.equal(early.status,2,early.stderr);
    assert.equal(JSON.parse(early.stdout).status,'assessment_not_due');
    const due=inspect(deadline,reportPath,scope.reportSha256,bundleDir,bundle.manifestSha256);
    assert.equal(due.status,0,due.stderr);
    assert.equal(JSON.parse(due.stdout).status,'synthetic_inputs_verified');
    assert.equal(JSON.parse(due.stdout).scoringPerformed,false);
    const wrongPin=inspect(deadline,reportPath,scope.reportSha256,bundleDir,digest('wrong bundle'));
    assert.equal(wrongPin.status,1);
    assert.equal(JSON.parse(wrongPin.stderr).reason,'discovery_file_sha_mismatch');
    const alteredReport=reportText+' ',changedFile=join(dir,'other-report.json');
    await writeFile(changedFile,alteredReport);
    const replaced=inspect(deadline,changedFile,sha(alteredReport),bundleDir,bundle.manifestSha256);
    assert.equal(replaced.status,1);
    assert.equal(JSON.parse(replaced.stderr).reason,'dl31_assessment_report_binding_mismatch');
    await writeFile(join(dir,'assessment-check.json'),JSON.stringify({early:JSON.parse(early.stdout),due:JSON.parse(due.stdout),
      replacedReport:JSON.parse(replaced.stderr),wrongBundle:JSON.parse(wrongPin.stderr)},null,2)+'\n');
  }
  const bad={...evidence,pages:[]};
  const buildEnrollment=source=>buildDl31EnrollmentInput(scope,archive,featureInput,
    {...first,archiveSha256:scope.sourceSha256.firstArchive},firstBody,source);
  assert.throws(()=>buildEnrollment(bad),/map_missing_from_league_response/);
  assert.throws(()=>buildEnrollment({...evidence,pages:[{...evidence.pages[0],rawBody:'[]'}]}),/page_hash_mismatch/);
  assert.throws(()=>buildEnrollment({...evidence,pages:[{...evidence.pages[0],fetchedAt:first.observedAt}]}),
    /map_after_page/);
  assert.throws(()=>buildEnrollment({...evidence,reportSha256:digest('wrong')}),/evidence_scope_mismatch/);
  const late=JSON.parse(evidence.register.rawBody);
  late.series[0].completedAt=capturedAt;
  const changed=JSON.stringify(late);
  assert.throws(()=>buildEnrollment({...evidence,register:{...evidence.register,rawBody:changed,bodySha256:sha(changed)}}),
    /series_outside_window|eligible_maps_changed|series_completion_changed/);
  await writeFile(join(dir,'manifest.json'),historyManifest+' ');
  assert.equal(run('features',output,result.manifestSha256,sha(historyManifest),inputPath).status,1);
  await writeFile(historyPath,historyText+' ');
  const tampered = run('verify',output,result.manifestSha256);
  assert.equal(tampered.status,1);
  assert.equal(JSON.parse(tampered.stderr).reason,'discovery_file_sha_mismatch');
  if (process.env.DL31_KEEP_SYNTHETIC_BUNDLE==='1') {
    await writeFile(historyPath,historyText);
    await writeFile(join(dir,'manifest.json'),historyManifest);
    command('verify-dl31-evaluation-bundle.mjs',reportPath,scope.reportSha256,bundleDir,bundle.manifestSha256);
    t.diagnostic(JSON.stringify({reportPath,reportSha256:scope.reportSha256,bundleDir,bundleSha256:bundle.manifestSha256}));
    retained=true;
  }
});
