import assert from 'node:assert/strict';
import {basename} from 'node:path';
import {readRegistryBlob} from './dl30-shared-history.mjs';

export async function* readFirstPairBundle(url,digest) {
  const bundle=JSON.parse(await readRegistryBlob(url,digest,1024*1024));
  assert(bundle.format==='shared-research-bundle-v1' && Array.isArray(bundle.files) &&
    bundle.files.length>0 && bundle.files.length<=1000);
  const seen=new Set();
  for (const f of bundle.files) {
    const name=basename(f.path);
    assert(/^[1-9]\d*-[1-9]\d*-[1-9]\d*\.json$/.test(name) && f.path==='.tools/dl30-first-pairs/'+name &&
      f.kind==='direct' && f.sha256===f.storedSha256 && !seen.has(name),'invalid receipt entry');
    seen.add(name);
    yield {name,bytes:await readRegistryBlob(url,f.sha256,1024*1024)};
  }
}
