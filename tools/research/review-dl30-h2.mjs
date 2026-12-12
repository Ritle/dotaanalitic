import assert from 'node:assert/strict';
import {realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {buildFiles} from './build-dl30-h2-enrollment.mjs';
import {capturePageFiles} from './capture-dl30-h2-final-league-page.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {exportArchiveFiles} from './export-dl30-h2-archive.mjs';
import {enrolledSeries,verifyDl30ReviewTime} from './prepare-dl30-h2-enrollment.mjs';
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};

const root = fileURLToPath(new URL('../../',import.meta.url));
const availableAt = new Date(policy.captureEndsBefore).toISOString();

export async function reviewDl30(args, {exportArchive = exportArchiveFiles, capturePage = capturePageFiles} = {}) {
  const [membership,membershipSha,history,historySha,recordedAt,graph,graphSha,inventory,inventorySha,directory,retry] = args;
  assert(args.length === 10 || (args.length === 11 && retry === '--retry-incomplete'),
    'expected_membership_history_time_graph_inventory_and_output_directory');
  assert([membershipSha,historySha,graphSha,inventorySha].every(value=>/^[a-f0-9]{64}$/.test(value)),
    'pinned_hash_required');
  if (new Date().toISOString() < availableAt) return {status:'window_open',availableAt};

  assert.equal(new Date(recordedAt).toISOString(),recordedAt,'expected_utc_milliseconds');
  const {data:membershipData} = await bounded(membership,1048576,membershipSha);
  verifyDl30ReviewTime(membershipData,recordedAt);
  enrolledSeries(membershipData);
  if (membershipData.rows.every(row=>row.status === 'awaiting_verified_maps')) {
    return {status:'awaiting_verified_maps',pendingSlots:membershipData.rows.map(row=>row.slot)};
  }

  const output = await realpath(directory);
  const rel = relative(await realpath(join(root,'.tools')),output);
  assert(rel && !rel.startsWith('..') && !isAbsolute(rel),'expected_private_output_directory');
  const page = await capturePage(retry ? [membership,membershipSha,retry] : [membership,membershipSha]);
  if (page.status !== 'page_ready') return page;

  const archive = await exportArchive([membership,membershipSha,history,historySha,recordedAt,join(output,'archive.json')]);
  const enrollment = await buildFiles([membership,membershipSha,archive.output,archive.sha256,graph,graphSha,
    page.output,page.sha256,inventory,inventorySha,join(output,'input.json')]);
  const status = enrollment.denominatorComplete ? 'enrollment_ready' : 'enrollment_incomplete';
  const report = {
    format:'dl30-h2-series-review-v1',status,recordedAt,reservationSha256:membershipData.reservationSha256,
    inputs:{...enrollment.sources,historySha},enrollmentSha256:enrollment.sha256,
    denominatorComplete:enrollment.denominatorComplete,knownPossibleMaps:enrollment.knownPossibleMaps,
    verifiedProDenominator:enrollment.verifiedProDenominator,eligibleMaps:enrollment.eligibleMaps,
    reasons:enrollment.reasons,pendingSlots:enrollment.pendingSlots,slots:enrollment.slots,
    syntheticOnly:enrollment.syntheticOnly,supplementalOnly:true,scoringAllowed:false,activationAllowed:false
  };
  const bytes = Buffer.from(JSON.stringify(report,null,2)+'\n');
  const reportPath = join(output,'review.json');
  await publishArchiveBytes(reportPath,bytes);
  return {status,output:reportPath,sha256:sha(bytes),eligibleMaps:report.eligibleMaps,pendingSlots:report.pendingSlots};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  reviewDl30(process.argv.slice(2)).then(result=>{
    console.log(JSON.stringify(result));
    if (result.status !== 'enrollment_ready') process.exitCode = 2;
  }).catch(error=>{
    console.error(/^[a-z0-9_]+$/.test(error.message) ? error.message : 'dl30_h2_review_failed');
    process.exitCode = 1;
  });
}
