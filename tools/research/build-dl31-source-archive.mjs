import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseSource} from '../../packages/ingestion/dist/quality.js';
import {MatchSchema} from '../../packages/ingestion/dist/opendota/schemas.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {readDl31DetailScope,verifyDl31MapDetails} from './capture-dl31-map-details.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {readDl31FirstArchive} from './verify-dl31-first-archive.mjs';
import {archiveLimits} from './conditional-blob-archive.mjs';
import policy from './player-hero-conditional-future-policy.json' with {type:'json'};

const root = fileURLToPath(new URL('../../',import.meta.url));
const maxArchiveBytes = 32*1024*1024;
const maxReceiptBytes = 17*1024*1024;
const Hash = /^[a-f0-9]{64}$/;
const MatchScope = MatchSchema.pick({series_id:true,start_time:true});
const serialize = value=>Buffer.from(JSON.stringify(value)+'\n');

async function privatePath(path,existing=true) {
  const base = await realpath(join(root,'.tools'));
  const full = resolve(root,path);
  const checked = existing ? await realpath(full) : join(await realpath(dirname(full)),basename(full));
  const rel = relative(base,checked);
  assert(rel && !rel.startsWith('..') && !isAbsolute(rel),'dl31_source_private_path_required');
  return checked;
}

export function projectDl31Detail(detail) {
  const {matchId,source,rawBody,observedAt} = detail;
  const {projection} = parseSource({source,rawBody},matchId);
  const projectedBody = JSON.stringify(projection);
  return {observedAt,receipt:{matchId,kind:'stored_projection',originalPayloadSha256:source.payloadSha256,
    rawBody:projectedBody,bodySha256:sha(projectedBody),fetchedAt:source.fetchedAt,
    adapterVersion:source.adapterVersion,endpoint:source.endpoint}};
}

function targetEligibility(scope,sourceRows,nativeMetadata) {
  const groups = scope.series.filter(slot=>slot.mapIds.length).map(slot=>{
    const sources = slot.mapIds.map(matchId=>sourceRows.get(matchId));
    const keys = sources.map(({matchId})=>{
      const {series_id} = nativeMetadata.get(matchId);
      return series_id ? JSON.stringify(['opendota',series_id]) : null;
    });
    const distinct = new Set(keys);
    const seriesKey = distinct.size===1 ? keys[0] : null;
    return {slot,sources,seriesKey,keys};
  });
  const claims = new Map();
  for (const {slot,keys} of groups) {
    for (const key of new Set([slot.seriesKey,...keys].filter(Boolean))) claims.set(key,(claims.get(key) ?? 0)+1);
  }
  const readiness = new Map();
  const missingHeroes = row=>row.target?.players.some(player=>player.heroId===null);
  for (const {slot,sources,seriesKey} of groups) {
    const reasons = [];
    if (slot.excludedWholeSeries) reasons.push('DL31_SERIES_EXCLUDED');
    if (!seriesKey || (slot.seriesKey && seriesKey!==slot.seriesKey) || claims.get(seriesKey)!==1) {
      reasons.push('DL31_NATIVE_SERIES_UNCONFIRMED');
    }
    if (sources.some(row=>!row.target || missingHeroes(row))) reasons.push('DL31_SERIES_MEMBER_SOURCE_UNAVAILABLE');
    for (const source of sources) {
      readiness.set(source.matchId,{matchId:source.matchId,seriesKey,prepared:reasons.length===0,
        reasons:[...source.reasons,...(missingHeroes(source)?['DL31_TARGET_HEROES_UNVERIFIED']:[]),...reasons]});
    }
  }
  return {readiness,historyBlockedKeys:new Set(claims.keys())};
}

export async function assembleDl31SourceArchive(scope,rawHistory,details,recordedAt,provenanceSha) {
  const {ConditionalSourceArchiveSchema,inspectConditionalSources} = await import('./conditional-future-source-binding.mjs');
  const history = ConditionalSourceArchiveSchema.parse(rawHistory);
  assert(history.targetMapIds.length===0,'dl31_source_history_contains_targets');
  assert.deepEqual(history.receipts.map(row=>row.matchId).sort(),[...history.historyMapIds].sort(),
    'dl31_source_history_receipt_universe_mismatch');
  assert.deepEqual(details.map(detail=>detail.receipt.matchId),scope.playedMapIds,'dl31_source_detail_universe_mismatch');
  const playedIds = new Set(scope.playedMapIds);
  assert(history.historyMapIds.every(matchId=>!playedIds.has(matchId)),'dl31_source_target_in_history');
  assert(history.recordedAt<=recordedAt && details.every(row=>row.observedAt<=recordedAt) &&
    (history.syntheticOnly || recordedAt<=new Date().toISOString()),'dl31_source_snapshot_clock_mismatch');

  const {rows:historyRows} = inspectConditionalSources(history);
  const usedReceiptIds = new Set(history.receipts.map(row=>row.receiptId));
  // The legacy reader requires decimal identifiers. New ones refer to this archive's rows.
  let nextReceiptId = 9223372036854775807n;
  const targetReceipts = details.map(({receipt})=>{
    while (usedReceiptIds.has(String(nextReceiptId))) nextReceiptId--;
    return {...receipt,receiptId:String(nextReceiptId--)};
  });
  const archive = {...history,recordedAt,targetMapIds:scope.playedMapIds,
    provenance:{kind:history.provenance.kind,sourceSha256:provenanceSha}};
  const {rows:targetRows} = inspectConditionalSources({...archive,historyMapIds:[],receipts:targetReceipts});
  const nativeMetadata = new Map(targetReceipts.map(row=>[row.matchId,MatchScope.parse(JSON.parse(row.rawBody))]));
  const {readiness,historyBlockedKeys} = targetEligibility(scope,new Map(targetRows.map(row=>[row.matchId,row])),nativeMetadata);
  const latestTargetStart = Math.max(0,...[...nativeMetadata.values()].map(row=>row.start_time ?? 0));
  const latestCutoff = BigInt(latestTargetStart)*1000000n;
  const eventStart = BigInt(Date.parse(scope.window.fromAt))*1000n;
  for (const row of historyRows) {
    assert(row.history && row.heroHistory,'dl31_source_history_unverified');
    const start = BigInt(row.history.startedAtUs), completed = BigInt(row.history.completedAtUs);
    // The feature builder applies the stricter cutoff separately for every target.
    assert(!latestTargetStart || (start<latestCutoff && completed<latestCutoff),
      'dl31_source_history_not_before_any_target');
    assert((row.target.eventId!==scope.leagueId || start<eventStart) && !historyBlockedKeys.has(row.history.seriesKey),
      'dl31_source_target_series_in_history');
  }
  const targets = scope.playedMapIds.map(id=>readiness.get(id));
  return {archive:ConditionalSourceArchiveSchema.parse({...archive,
    targetMapIds:targets.filter(row=>row.prepared).map(row=>row.matchId),
    receipts:[...history.receipts,...targetReceipts]}),targets};
}

async function prepare(sources,clock) {
  for (const source of Object.values(sources)) {
    assert(typeof source.sha256==='string' && Hash.test(source.sha256),'dl31_source_sha_required');
  }
  const reportPath = await privatePath(sources.report.path);
  const historyPath = await privatePath(sources.history.path);
  const detailDir = await privatePath(sources.details.path);
  const scope = await readDl31DetailScope(reportPath,sources.report.sha256);
  await verifyDl31MapDetails(scope,detailDir,sources.details.sha256);
  const {data:detailsManifest} = await bounded(join(detailDir,'manifest.json'),1048576,sources.details.sha256);
  const {data:history} = await bounded(historyPath,maxArchiveBytes,sources.history.sha256);
  const details = [];
  let projectedBytes = 0;
  for (const reference of detailsManifest.receipts) {
    const {data} = await bounded(join(detailDir,reference.file),maxReceiptBytes,reference.sha256);
    const projection = projectDl31Detail(data);
    projectedBytes+=serialize(projection).length;
    assert(projectedBytes<maxArchiveBytes,'dl31_source_archive_size_exceeded');
    details.push(projection);
  }
  const latestObservation = [history.recordedAt,...details.map(row=>row.observedAt)].sort().at(-1);
  const recordedAt = clock ?? (history.syntheticOnly ? latestObservation : new Date().toISOString());
  const sourceSha = sha(serialize([sources.report.sha256,sources.details.sha256,sources.history.sha256]));
  const {archive,targets} = await assembleDl31SourceArchive(scope,history,details,recordedAt,sourceSha);
  const archiveBytes = serialize(archive);
  assert(archiveBytes.length<=maxArchiveBytes,'dl31_source_archive_size_exceeded');
  const manifest = {format:'dl31-h2-source-archive-manifest-v1',sources,registrationSha256:scope.receiptSha256,
    recordedAt,syntheticOnly:archive.syntheticOnly,archiveSha256:sha(archiveBytes),
    playedMaps:targets.length,preparedMaps:archive.targetMapIds.length,historyMaps:archive.historyMapIds.length,
    targets,evaluationAllowed:false};
  return {archiveBytes,manifest,manifestBytes:serialize(manifest),scope,archive,history};
}

export function compileDl31SourceRuntime() {
  execFileSync(process.execPath,['node_modules/typescript/bin/tsc','tools/research/conditional-future-holdout.mts',
    '--strict','--noUncheckedIndexedAccess','--skipLibCheck','--target','ES2022','--module','NodeNext',
    '--moduleResolution','NodeNext','--typeRoots','packages/db/node_modules/@types','--outDir','.tools/s304-future-runtime'],
    {cwd:root,stdio:'pipe',timeout:120000});
}

async function main() {
  const [mode,...args] = process.argv.slice(2);
  assert((mode==='build' && args.length===7) || (mode==='verify' && args.length===2) ||
    (mode==='features' && args.length===4) || (mode==='enrollment' && args.length===7),'dl31_source_arguments_required');
  compileDl31SourceRuntime();
  let prepared, directory;
  if (mode==='build') {
    const [report,reportSha,detailDir,detailSha,history,historySha,output] = args;
    const ref = async (path,sha256)=>({path:relative(root,await privatePath(path)),sha256});
    const sources = {report:await ref(report,reportSha),details:await ref(detailDir,detailSha),
      history:await ref(history,historySha)};
    directory = await privatePath(output,false);
    prepared = await prepare(sources);
    await mkdir(directory,{mode:0o700});
    await publishArchiveBytes(join(directory,'archive.json'),prepared.archiveBytes);
    await publishArchiveBytes(join(directory,'manifest.json'),prepared.manifestBytes);
  } else {
    const [path,manifestSha] = args;
    assert(Hash.test(manifestSha),'dl31_source_sha_required');
    directory = await privatePath(path);
    const saved = await bounded(join(directory,'manifest.json'),1048576,manifestSha);
    assert.equal(saved.data.format,'dl31-h2-source-archive-manifest-v1','dl31_source_manifest_format');
    prepared = await prepare(saved.data.sources,saved.data.recordedAt);
    assert(saved.bytes.equals(prepared.manifestBytes),'dl31_source_manifest_replay_mismatch');
    await bounded(join(directory,'archive.json'),maxArchiveBytes,prepared.manifest.archiveSha256);
  }
  if (mode==='features' || mode==='enrollment') {
    const historyManifestSha = args[2], outputPath=args.at(-1);
    assert(Hash.test(historyManifestSha),'dl31_source_sha_required');
    const ref = prepared.manifest.sources.history;
    const historyManifest = await privatePath(join(dirname(ref.path),'manifest.json'));
    const {data:m} = await bounded(historyManifest,4194304,historyManifestSha);
    assert(m.format==='dl31-pc2-history-manifest-v1' && m.archiveSha256===ref.sha256 &&
      sha(serialize(m.basis))===prepared.history.provenance.sourceSha256,'dl31_features_history_basis_mismatch');
    assert([m.basis.identityRevision,m.basis.warmupFromAtUs].every(v=>typeof v==='string' && /^(0|[1-9]\d{0,17})$/.test(v)),
      'dl31_features_history_export_revision_required');
    const exclusion = policy.independence.exposure;
    let exposure = prepared.scope.requiredExposure;
    if (!prepared.archive.syntheticOnly) {
      const {data} = await bounded(await privatePath(exclusion.path),maxArchiveBytes,exclusion.sha256);
      exposure = {sourceSha256:exclusion.sha256,mapIds:data.result.ledger.mapIds,seriesKeys:data.result.ledger.canonicalSeriesKeys};
    }
    const {buildDl31FeatureInput} = await import('./prepare-dl31-feature-input.mjs');
    const input = buildDl31FeatureInput(prepared.scope,prepared.archive,m.basis,exposure);
    let document=input;
    if (mode==='enrollment') {
      const [firstDir,evidenceFile,evidenceSha]=args.slice(3,6);
      assert(Hash.test(evidenceSha),'dl31_source_sha_required');
      const firstPath=await privatePath(firstDir);
      const first=await readDl31FirstArchive(firstPath,prepared.scope.sourceSha256.firstArchive);
      const body=await bounded(join(firstPath,'response.json'),archiveLimits.bodyBytes,first.bodySha256);
      const evidence=await bounded(await privatePath(evidenceFile),maxArchiveBytes,evidenceSha);
      let enrollmentEvidence=evidence.data;
      if (Object.hasOwn(enrollmentEvidence,'registerReview')) {
        assert(!Object.hasOwn(enrollmentEvidence,'register'),'dl31_enrollment_ambiguous_register');
        const {registerReview,...rest}=enrollmentEvidence;
        const {readDl31RegisterReview}=await import('./review-dl31-series-register.mjs');
        enrollmentEvidence={...rest,register:await readDl31RegisterReview(prepared,registerReview,privatePath)};
      }
      if (Object.hasOwn(enrollmentEvidence,'finalLeaguePage')) {
        const {finalLeaguePage,...rest}=enrollmentEvidence;
        const {readDl31FinalLeaguePage}=await import('./capture-dl31-final-league-page.mjs');
        const saved=await readDl31FinalLeaguePage(prepared.scope,first,await privatePath(finalLeaguePage.path),finalLeaguePage.sha256);
        assert(saved.status==='final_league_page_saved','dl31_enrollment_final_page_unavailable');
        enrollmentEvidence={...rest,pages:[saved.page,...rest.pages]};
      }
      const {buildDl31EnrollmentInput}=await import('./prepare-dl31-enrollment-input.mjs');
      document=buildDl31EnrollmentInput(prepared.scope,prepared.archive,input,first,
        new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body.bytes),enrollmentEvidence);
    }
    const bytes = serialize(document), path = await privatePath(outputPath,false);
    assert(bytes.length<=maxArchiveBytes,'dl31_features_size_exceeded');
    await publishArchiveBytes(path,bytes);
    return {status:mode==='features'?'dl31_feature_input_saved':'dl31_enrollment_input_saved',
      path,sha256:sha(bytes),archiveSha256:prepared.manifest.archiveSha256,
      ...(mode==='enrollment'?{assemblyManifestSha256:args[1],historyManifestSha256:historyManifestSha,
        firstArchiveSha256:prepared.scope.sourceSha256.firstArchive,evidenceSha256:args[5]}:{}),
      playedMaps:prepared.scope.playedMapCount,preparedMaps:input.targets.length,syntheticOnly:input.syntheticOnly,
      evaluationAllowed:false};
  }
  const {archiveSha256,playedMaps,preparedMaps,historyMaps,syntheticOnly} = prepared.manifest;
  return {status:mode==='build'?'dl31_source_archive_saved':'dl31_source_archive_verified',
    directory,manifestSha256:sha(prepared.manifestBytes),archiveSha256,playedMaps,preparedMaps,historyMaps,
    syntheticOnly,evaluationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try { console.log(JSON.stringify(await main(),null,2)); }
  catch (error) {
    const reason = error?.message;
    console.error(JSON.stringify({status:'dl31_source_archive_blocked',
      reason:typeof reason==='string' && /^[a-z0-9_]+$/.test(reason)?reason:'invalid_dl31_source_archive'}));
    process.exitCode = 1;
  }
}
