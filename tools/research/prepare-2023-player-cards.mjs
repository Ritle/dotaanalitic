import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {createDatabase, IdentityProvisioner} from '../../packages/db/dist/index.js';
import {sha} from './research-inputs.mjs';

const [output] = process.argv.slice(2);
assert(output && process.env.DATABASE_URL);
const read = async path => {
  const bytes = await readFile(path);
  return {data:JSON.parse(bytes),digest:sha(bytes)};
};
const review = await read('docs/evidence/s3-09-bo3-2023-stratz-pro-names.json');
const catalogue = await read('docs/evidence/s3-09-bo3-2023-opendota-accounts.json');
const profiles = await read('docs/evidence/s3-09-bo3-2023-profile-anchors.json');
const clock = new Date().toISOString();
const catalogueAccounts = [];
const profileBatches = [];
for (const {steam32,proName} of review.data.accounts) {
  const directory = catalogue.data.rows.find(r=>r.accountId===steam32 && r.name===proName);
  if (directory) {
    catalogueAccounts.push({accountId:steam32,steam64:directory.steam64,alias:proName});
    continue;
  }
  const profile = profiles.data.find(r=>r.steam32===steam32);
  assert(profile?.proName===proName,'Unverified profile '+steam32);
  profileBatches.push({schemaVersion:1,policyVersion:'reviewed-current-profile-v1',reviewedAt:clock,
    source:{reportSha256:profiles.digest,payloadSha256:profile.payloadSha256,url:profile.url,
      knownAt:profile.fetchedAt,fetchedAt:profile.fetchedAt},
    professionalAlias:{accountId:steam32,sourceKey:'stratz:player:'+steam32,name:proName,
      payloadSha256:profile.stratzSha256,fetchedAt:profile.stratzAt},
    accounts:[{accountId:steam32,steam64:profile.steam64,alias:proName}]});
}
const batches = [{schemaVersion:1,policyVersion:'reviewed-current-accounts-v1',reviewedAt:clock,
  source:{reportSha256:catalogue.digest,payloadSha256:catalogue.data.payloadSha256,url:catalogue.data.url,
    knownAt:catalogue.data.fetchedAt,fetchedAt:catalogue.data.fetchedAt},accounts:catalogueAccounts},...profileBatches];
const db = createDatabase(process.env.DATABASE_URL);
try {
  const provisioner = new IdentityProvisioner(db);
  const plans = [];
  for (const batch of batches) {
    const plan = await provisioner.preview(batch);
    plans.push({batch,plan});
  }
  assert.equal(plans.flatMap(p=>p.plan.rows).length,10);
  await writeFile(output,JSON.stringify({format:'bo3-2023-player-card-plan-v1',reviewSha256:review.digest,
    plans},null,2)+'\n',{flag:'wx'});
  assert(plans.every(p=>p.plan.status!=='blocked'),'A card requires conflict review');
} finally {
  await db.destroy();
}
