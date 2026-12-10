import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {id, sha} from './exposure-ledger-core.mjs';
import {inventoryFromReview, readPcInventories} from './reconcile-dl30-pc-inventories.mjs';
import {privateSwissInventory} from './register-dl30-swiss.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

const [pc2, pc2Sha, privateOutput, reportOutput, ...extra] = process.argv.slice(2);
assert(reportOutput && !extra.length && process.env.RESEARCH_DATABASE_URL,
  'usage: review-dl31-pc-exclusions.mjs PC2_LOCAL_REPORT SHA PRIVATE_OUTPUT REPORT_OUTPUT');
const pc1 = '../../.tools/pc2-h2-cross-pc-exclusions-20261205/s304-dl30-local-series-review-2026-11-22T22-31-14-197Z.json';
const pc1Sha = '8b747015d726a0bdf99bbdfdb47bb62c4247237c24da0463f74967fe6d15646a';
const pins = {pc1: pc1Sha, pc2: pc2Sha,
  previousPc2: 'ff0d3ad50f0c7cedcbf8f873d4ce3152e43900c944dfc25207e59b58b2fd6c27',
  privateR2: '534d0dd5d1941637bb2a9e5db1703f34728b5b29fb0ef00a0f6c08661dbde46d',
  pc1Database: '5f581a700a6ea087d2641bfb1ad62ef0b3882315e8dd542e7085f86dad1d13ef',
  pc1Archives: 'ac811d9a67f7fe0896e097c1b219fe81a6f74f0700b847036f2ab3e9c5484efe',
  swissCrosswalk: 'bad74b17f4bfa175578ccb7e6ee81cbbf241041d90d9b5b4d2471935e26bb781',
  swissInputs: '514696300f14edb85988a779caef2630cfed11e552b9c324f9102c3a284cadc9'};
async function load(path, digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), digest, 'changed_source: '+path);
  return JSON.parse(bytes);
}
const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const project = fn => Object.fromEntries(fields.map(k => [k,fn(k)]));
const counts = inv => project(k => inv[k].length);
const union = (...sources) => project(k => [...new Set(sources.flatMap(s => s[k].map(id)))].sort());
function difference(left,right) {
  return project(k => {
    const known = new Set(right[k]);
    return left[k].filter(value => !known.has(value));
  });
}
const oldPc2 = inventoryFromReview(await load('../../.tools/series-pc2-offline-20261205-h2.json', pins.previousPc2));
const current = inventoryFromReview(await load(pc2, pc2Sha));
assert.deepEqual(union(oldPc2,current),current, 'previous_pc2_ids_missing');
const oldPrivate = privateSwissInventory(await readFile('../../.tools/pc2-h2-private-exclusions-20261205-r2.json','utf8'), pins.privateR2);
const database = await load('.tools/pc1-bo3-local-db-ids-20261207.json', pins.pc1Database);
const archives = await load('.tools/pc1-bo3-archive-exposures-r1.json', pins.pc1Archives);
assert.deepEqual(Object.keys(archives).sort(), ['archived','dl30','ledger']);
const expanded = union(oldPrivate, database.inventory, ...Object.values(archives));
const privateBytes = Buffer.from(JSON.stringify({format:'dl30-private-exposure-v1',mapIds:expanded.mapIds,
  seriesKeys:[...expanded.openDotaSeriesIds.map(v => JSON.stringify(['opendota',v])),
    ...expanded.pandaScoreMeetingIds.map(v => JSON.stringify(['pandascore',v]))].sort()},null,2)+'\n');
const privateSha = sha(privateBytes);
const privateInventory = privateSwissInventory(privateBytes.toString('utf8'),privateSha);
assert.deepEqual(privateInventory,expanded);
const args = [pc1,pc1Sha,pc2,pc2Sha];
const previous = await readPcInventories(...args,{privateInventory:oldPrivate});
const shared = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
const oldUnion = union(previous.inventory,shared.inventory);
const standard = await readPcInventories(...args,{connectionString:process.env.RESEARCH_DATABASE_URL,privateInventory,publish:false});
assert.deepEqual(standard.report.sharedRegistry.revisions,shared.revisions,'registry_changed_repeat_check');
assert.deepEqual(standard.inventory,union(oldUnion,expanded));
const added = difference(standard.inventory,oldUnion);
const swiss = await load('.tools/pc2-h2-dl30-swiss-crosswalk-20261210.json',pins.swissCrosswalk);
const inputs = await load('.tools/pc2-h2-dl30-swiss-conditional-coverage-20261210.json',pins.swissInputs);
const excluded = project(k => new Set(standard.inventory[k]));
const newlyExcluded = [];
let remainingMaps = 0, remainingSeries = 0;
for (const row of swiss.ledger) {
  const seriesId = row.openDotaSeriesId;
  const mapIds = row.maps.map(map => map.mapId);
  const result = screenExposure({seriesId,mapIds,meetingId:row.pandaScoreMeetingId},excluded);
  if (result.status === 'excluded_whole_series') {
    if (row.exposure.status === 'no_known_overlap') newlyExcluded.push({seriesId,mapIds,hits:result.hits});
    continue;
  }
  assert(result.status === 'no_known_overlap' && row.exposure.status === result.status,'swiss_exclusion_regressed');
  const features = inputs.ledger.find(s => s.seriesId === seriesId);
  assert(features?.allInputsAvailable && features.maps.every(m => m.inputsAvailable));
  assert.deepEqual(features.maps.map(m => m.id).sort(),mapIds.sort());
  remainingMaps += mapIds.length;
  remainingSeries++;
}
const report = {format:'dl31-pc-exclusion-comparison-v1',checkedAt:shared.observedAt,pins,
  reviewTimes:{pc1:standard.report.reviews.local.capturedAt,pc2:standard.report.reviews.peer.capturedAt,
    pc1Database:database.observedAt},pc2Added:counts(difference(current,oldPc2)),
  pc2Counts:counts(current),pc1Counts:counts(inventoryFromReview(await load(pc1,pc1Sha))),
  shared:{counts:counts(shared.inventory),revisions:shared.revisions},oldUnionSha256:sha(JSON.stringify(oldUnion)),
  added,addedCounts:counts(added),privateSha,privateCounts:counts(expanded),
  outsideShared:counts(difference(standard.inventory,shared.inventory)),
  registrationUnion:standard.report.total,registrationUnionSha256:standard.report.unionSha256,
  dl30SwissRetrospective:{denominator:swiss.complete.maps,minimum:swiss.minimumMapsAt80Percent,
    remainingMaps,remainingSeries,newlyExcluded},
  registryWrite:false,targetMembershipCompared:false,registrationPerformed:false,completeGlobalInventory:false};
await publishArchiveBytes(privateOutput,privateBytes);
const bytes = JSON.stringify(report,null,2)+'\n';
await writeFile(reportOutput,bytes,{flag:'wx'});
console.log(JSON.stringify({sha256:sha(bytes),...report,added:undefined,shared:{counts:report.shared.counts,
  revisions:shared.revisions.length}}));
