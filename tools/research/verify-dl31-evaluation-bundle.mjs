import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {checkDl31EvaluationCohort,prepareDl31EvaluationScope} from './prepare-dl31-evaluation-scope.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));
const hash = value => assert(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'dl31_bundle_sha_required');
const sameIds = (actual,expected,reason)=>assert.deepEqual([...actual].sort(),[...expected].sort(),reason);

/** Call only with artifacts replayed by conditional-evaluation-files. */
export function bindDl31EvaluationBundle(scope,{archive,featureInput,cohort,features,labels}) {
  const verified = checkDl31EvaluationCohort(scope,cohort);
  assert(archive.syntheticOnly===verified.syntheticOnly && featureInput.syntheticOnly===verified.syntheticOnly &&
    features.syntheticOnly===verified.syntheticOnly && labels.syntheticOnly===verified.syntheticOnly,
  'dl31_bundle_synthetic_mismatch');
  for (const field of ['mapIds','seriesKeys']) {
    const applied = new Set(featureInput.exposure[field]);
    assert(scope.requiredExposure[field].every(value=>applied.has(value)),'dl31_bundle_missing_slot_exclusion');
  }
  const archivedById = new Map(archive.receipts.map(row=>[row.matchId,row]));
  assert.equal(archivedById.size,archive.receipts.length,'dl31_bundle_duplicate_source');
  assert(scope.playedMapIds.every(matchId=>archivedById.has(matchId)),'dl31_map_detail_receipt_missing');
  const playedIds = new Set(scope.playedMapIds);
  assert(archive.targetMapIds.every(matchId=>playedIds.has(matchId)),'dl31_bundle_foreign_target');
  assert.equal(features.format,'conditional-evaluation-features-v1');
  assert.equal(labels.format,'conditional-evaluation-labels-v1');
  sameIds(features.rows.map(row=>row.matchId),cohort.pairedMapIds,'dl31_bundle_feature_ids_mismatch');
  sameIds(labels.rows.map(row=>row.matchId),cohort.pairedMapIds,'dl31_bundle_label_ids_mismatch');
  const labelsById = new Map(labels.rows.map(row=>[row.matchId,row]));
  const cohortById = new Map(cohort.rows.map(row=>[row.matchId,row]));
  for (const feature of features.rows) {
    const {matchId} = feature;
    const label = labelsById.get(matchId), row = cohortById.get(matchId), receipt = archivedById.get(matchId);
    assert(feature.seriesKey===label.seriesKey && feature.seriesKey===row.seriesKey &&
      feature.eventId===scope.leagueId && label.eventId===scope.leagueId,'dl31_bundle_pair_scope_mismatch');
    assert(feature.cutoffAtUs===label.startedAtUs &&
      feature.cutoffAtUs===String(BigInt(Date.parse(row.startedAt))*1000n),'dl31_bundle_feature_cutoff_mismatch');
    assert(label.receiptId===receipt.receiptId && label.payloadSha256===receipt.originalPayloadSha256 &&
      label.retainedBodySha256===receipt.bodySha256 && label.receiptKind===receipt.kind,'dl31_bundle_label_receipt_mismatch');
  }
  return {...verified,status:'dl31_bundle_sources_bound',format:'dl31-evaluation-bundle-binding-v1',
    archivedPlayedMaps:scope.playedMapIds.length,
    technicalSlots:scope.series.filter(s=>s.technicalNoMaps).map(({slot,pandaScoreMeetingId})=>({slot,pandaScoreMeetingId})),
    excludedPlayedMaps:scope.requiredExposure.mapIds.length,
    playedMapsWithRawHttp:scope.playedMapIds.filter(matchId=>archivedById.get(matchId).kind==='raw_http').length,
    featureRows:features.rows.length,labelRows:labels.rows.length,scoringPerformed:false};
}

async function pinned(path,expected,limit=33554432) {
  hash(expected);
  return (await bounded(resolve(root,path),limit,expected)).data;
}

export async function verifyDl31EvaluationBundle(reportPath,reportSha,directory,bundleSha) {
  const input = await pinned(reportPath,reportSha,8388608);
  const scope = prepareDl31EvaluationScope(input,reportSha);
  const manifest = await pinned(join(directory,'manifest.json'),bundleSha);
  assert.equal(manifest.format,'conditional-evaluation-files-v1','dl31_bundle_manifest_format');
  execFileSync(process.execPath,['tools/research/conditional-evaluation-files.mjs','verify',directory,bundleSha],
    {cwd:root,timeout:180000,maxBuffer:1048576,stdio:'pipe'});
  const sourceRef = manifest.parents.source;
  const source = await pinned(join(sourceRef.directory,'manifest.json'),sourceRef.manifestSha256);
  const [archive,featureInput,cohort,features,labels] = await Promise.all([
    pinned(source.sources.archive.path,source.sources.archive.sha256),
    pinned(source.sources.input.path,source.sources.input.sha256),
    ...['cohort','features','labels'].map(name=>pinned(join(directory,name+'.json'),manifest.artifacts[name+'.json']))
  ]);
  return {...bindDl31EvaluationBundle(scope,{archive,featureInput,cohort,features,labels}),
    bundleSha256:bundleSha,archiveSha256:source.sources.archive.sha256,
    featureInputSha256:source.sources.input.sha256};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const [report,reportSha,directory,bundleSha,...extra] = process.argv.slice(2);
    assert(report && reportSha && directory && bundleSha && !extra.length,'dl31_bundle_arguments_required');
    console.log(JSON.stringify(await verifyDl31EvaluationBundle(report,reportSha,directory,bundleSha),null,2));
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'evaluation_bundle_blocked',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'invalid_or_unreplayable_evaluation_bundle'}));
    process.exitCode = 1;
  }
}
