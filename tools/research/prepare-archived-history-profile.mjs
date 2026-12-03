import assert from 'node:assert/strict';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {Steam32Schema} from '../../packages/contracts/dist/index.js';
import {prepareCurrentProfile} from '../../packages/ingestion/dist/index.js';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const maxArchiveBytes=16*1024*1024;
const shaPattern=/^[a-f0-9]{64}$/;

/** Project one already previewed numeric account into the standard provision CLI. */
export function prepareArchivedProfile(archive,accountId) {
  Steam32Schema.parse(accountId);
  const plan=archive.plans?.[accountId];
  assert(plan?.accountId===accountId && Array.isArray(plan.reasons) && plan.reasons.length===0 &&
    shaPattern.test(plan.fingerprint),'archive has no successful numeric preview for this account');
  const saved=archive.sources?.profiles?.[accountId];
  assert(saved?.source?.endpoint==='/players/'+accountId,'archive has no matching profile capture');
  assert(saved.source.provider===undefined || saved.source.provider==='opendota','wrong profile provider');
  assert(saved.source.knownAt==null,'unexpected profile availability assertion');
  const capture={schemaVersion:1,mode:'current_profile_capture',accountId,
    observation:{rawBody:saved.rawBody,source:{provider:'opendota',endpoint:saved.source.endpoint,
      fetchedAt:saved.source.fetchedAt,knownAt:null,payloadSha256:saved.source.payloadSha256}}};
  const selection={accountIds:[accountId],reviewedAt:archive.sources.reviewedAt};
  assert(Date.parse(selection.reviewedAt)<=Date.now(),'archive review is in the future');
  prepareCurrentProfile(capture,sha256(JSON.stringify(capture)),selection);
  return {capture,selection};
}

async function main(path,digest,accountId,directory) {
  assert(shaPattern.test(digest),'invalid archive SHA-256');
  assert((await stat(path)).size<=maxArchiveBytes,'archive is too large');
  const bytes=await readFile(path);
  assert.equal(sha256(bytes),digest,'archive SHA-256 mismatch');
  const archive=JSON.parse(gunzipSync(bytes,{maxOutputLength:64*1024*1024}));
  const {capture,selection}=prepareArchivedProfile(archive,accountId);
  await writeFile(join(directory,'profile.json'),JSON.stringify(capture,null,2)+'\n',{flag:'wx'});
  await writeFile(join(directory,'selection.json'),JSON.stringify(selection,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({accountId,fetchedAt:capture.observation.source.fetchedAt,archiveSha256:digest}));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  assert.equal(args.length,4,'expected ARCHIVE.gz SHA256 ACCOUNT_ID OUTPUT_DIRECTORY');
  await main(...args);
}
