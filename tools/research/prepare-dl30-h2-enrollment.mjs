import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {id,sha} from './exposure-ledger-core.mjs';
import {compileDl31SourceRuntime} from './build-dl31-source-archive.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import binding from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};

const hash = /^[a-f0-9]{64}$/;
const unique = (values,reason)=>assert.equal(new Set(values).size,values.length,reason);
const members = row=>row.maps.map(map=>map.matchId);

export function enrolledSeries(membership) {
  assert(membership.format==='h2-shared-series-map-membership-v1' && membership.supplementalOnly===true &&
    membership.scoringAllowed===false && membership.activationAllowed===false,'invalid_membership_scope');
  assert(hash.test(membership.reservationSha256) && Number.isFinite(Date.parse(membership.registeredAt)),
    'invalid_membership_reservation');
  const rows = membership.rows;
  assert(Array.isArray(rows) && rows.length && rows.every(row=>policy.slots.includes(row.slot)),'unknown_playoff_slot');
  unique(rows.map(row=>row.slot),'duplicate_playoff_slot');
  const played = rows.filter(row=>row.status!=='awaiting_verified_maps');
  assert(rows.filter(row=>row.status==='awaiting_verified_maps').every(row=>!('maps' in row || 'seriesId' in row)),
    'pending_slot_has_maps');
  for (const row of played) {
    assert(['enrolled_for_h2','excluded_whole_series','reservation_after_actual_start'].includes(row.status),'unknown_status');
    id(row.seriesId);
    assert(Array.isArray(row.maps) && [2,3].includes(row.maps.length),'invalid_bo3_map_count');
    for (const map of row.maps) { id(map.matchId); id(map.receiptId); }
  }
  unique(played.map(row=>row.seriesId),'duplicate_native_series');
  unique(played.flatMap(members),'duplicate_map');
  unique(played.flatMap(row=>row.maps.map(map=>map.receiptId)),'duplicate_receipt');
  const enrolled = played.filter(row=>row.status==='enrolled_for_h2');
  const targetIds = enrolled.flatMap(members);
  assert.equal(enrolled.length,membership.series,'membership_series_count');
  assert.deepEqual(targetIds,membership.mapIds,'membership_map_list');
  return enrolled;
}

export function verifyDl30ReviewTime(membership,recordedAt) {
  assert.equal(membership.reservationSha256,'bfb0d70269f2e63f23b7bad3db775502ef49cff718bafbb4bb5802ea58c766cc',
    'unexpected_dl30_reservation');
  assert(Date.parse(recordedAt)>=Date.parse(policy.captureEndsBefore) && Date.parse(recordedAt)<=Date.now(),'outside_closed_review');
}

export async function reviewEnrollment(membership,archive,template) {
  const {verifyConditionalEnrollment} = await import('./conditional-enrollment.mjs');
  const enrolled = enrolledSeries(membership), targetIds = membership.mapIds;
  assert.deepEqual([...targetIds].sort(),[...archive.targetMapIds].sort(),'archive_target_scope_mismatch');
  if (template.preparedTargetIds?.length) {
    assert.deepEqual([...template.preparedTargetIds].sort(),[...targetIds].sort(),'template_target_scope_mismatch');
  }
  const input = {...template,preparedTargetIds:targetIds};
  if (!archive.syntheticOnly) {
    verifyDl30ReviewTime(membership,archive.recordedAt);
    assert(Date.parse(input.snapshotAt)<=Date.now(),'outside_closed_review');
  }
  const review = verifyConditionalEnrollment(input,archive);
  const byMap = new Map(review.rows.map(row=>[row.matchId,row]));
  const receipts = new Map(archive.receipts.map(row=>[row.matchId,row]));
  for (const group of enrolled) {
    const series = review.series.find(item=>item.nativeSeriesId===group.seriesId);
    assert(series && (archive.syntheticOnly || series.leagueId===binding.league),'registered_series_missing');
    assert.deepEqual([...series.mapIds].sort(),members(group).sort(),'registered_series_members_mismatch');
    assert(!series.reasons.includes('SERIES_UNLISTED_MEMBER'),'unlisted_series_member');
    for (const {matchId,receiptId} of group.maps) {
      const row = byMap.get(matchId);
      const detail = receipts.get(matchId);
      assert.equal(detail?.receiptId,receiptId,'outcome_receipt_mismatch');
      assert(row?.metadata.series_id===group.seriesId && row.metadata.leagueid===series.leagueId &&
        !row.reasons.includes('METADATA_CONFLICT'),'source_series_or_league_mismatch');
      const native = JSON.parse(detail.rawBody);
      assert(String(native.series_id)===group.seriesId && String(native.leagueid)===series.leagueId &&
        String(native.match_id)===matchId,'source_detail_mismatch');
    }
  }
  return {input,review};
}

export async function prepareEnrollment(membership,archive,template) {
  return (await reviewEnrollment(membership,archive,template)).input;
}

export async function prepareFiles(args) {
  assert(args.length===7,'expected_membership_sha_archive_sha_template_sha_output');
  const [membershipPath,membershipSha,archivePath,archiveSha,templatePath,templateSha,output] = args;
  assert([membershipSha,archiveSha,templateSha].every(value=>hash.test(value)),'expected_pinned_sha256');
  const [membership,archive,template] = await Promise.all([
    bounded(membershipPath,1024*1024,membershipSha),bounded(archivePath,32*1024*1024,archiveSha),
    bounded(templatePath,32*1024*1024,templateSha)
  ]);
  const input = await prepareEnrollment(membership.data,archive.data,template.data);
  const bytes = Buffer.from(JSON.stringify(input)+'\n');
  await publishArchiveBytes(output,bytes);
  return {membershipSha,archiveSha,templateSha,output,sha256:sha(bytes),maps:input.preparedTargetIds.length,
    pendingSlots:membership.data.rows.filter(row=>row.status==='awaiting_verified_maps').map(row=>row.slot),
    supplementalOnly:true,scoringAllowed:false,activationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  compileDl31SourceRuntime();
  console.log(JSON.stringify(await prepareFiles(process.argv.slice(2))));
}
