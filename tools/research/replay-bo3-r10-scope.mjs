import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const [planPath, inventoryPath, auditPath, ...extra] = process.argv.slice(2);
assert(planPath && inventoryPath && auditPath && extra.length === 0,
  'Usage: replay-bo3-r10-scope PLAN.json INVENTORY.json AUDIT.json');
const [planBytes, inventoryBytes, auditBytes] = await Promise.all([planPath,inventoryPath,auditPath].map(path => readFile(path)));
const [plan, inventory, audit] = [planBytes,inventoryBytes,auditBytes].map(bytes => JSON.parse(bytes.toString('utf8')));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(plan.format,'bo3-direct-prospective-scope-plan-v1');
assert.equal(inventory.format,'series-exposure-review-v1');
assert.equal(audit.format,'s3-09-bo3-registration-exposure-audit-v1');
assert.equal(sha(planBytes),audit.planSha256);
assert.equal(sha(inventoryBytes),plan.exposure.inventory.sha256);
assert.equal(sha(inventoryBytes),audit.frozenInventorySha256);
assert(plan.editions.every(edition => edition.binding === null &&
  (edition.plannedBo3 === null || (Number.isSafeInteger(edition.plannedBo3) && edition.plannedBo3 >= 0))),
  'This replay expects the unbound r10 scope');

const {minimumEligible,minimumCoverage} = audit.registration.plannedBo3;
const planned = plan.editions.reduce((sum,edition) => sum+(edition.plannedBo3 ?? 0),0);
assert.equal(planned,audit.registration.plannedBo3.total);
assert.equal(audit.registration.plannedBo3.fromVerifiedEditions,0);
const required = Math.max(minimumEligible,Math.ceil(planned*minimumCoverage));
assert.equal(required,audit.registration.capacity.minimumEligibleAtPlannedVolume);
assert.equal(audit.registration.scopeReady,false);
assert.equal(inventory.completeGlobalInventory,false);
const inventoryCounts = {mapIds:new Set(inventory.mapIds).size,openDotaSeriesIds:0,pandaScoreMeetingIds:0};
assert.equal(inventoryCounts.mapIds,inventory.mapIds.length);
for (const key of new Set(inventory.seriesKeys)) {
  const [provider] = JSON.parse(key);
  assert(provider === 'opendota' || provider === 'pandascore','Invalid series namespace');
  inventoryCounts[provider==='opendota'?'openDotaSeriesIds':'pandaScoreMeetingIds']++;
}
for (const [field,total] of Object.entries(inventoryCounts)) assert.equal(total,audit.inventoryCoverage[field].frozen);
console.log(JSON.stringify({status:'unavailable',plannedBo3:planned,confirmedBo3:0,requiredEligible:required,inventoryCounts}));
