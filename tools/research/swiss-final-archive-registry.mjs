import assert from 'node:assert/strict';
import {sql} from '../../packages/db/dist/index.js';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {sha} from './exposure-ledger-core.mjs';

export const swissFinalArchiveFormat='dl30-swiss-final-pages-v1';
const catalogueFormat='shared-research-report-v1';
const artifactLimit=16*1024*1024;
const validSha=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const parse=bytes=>parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));

function nameFor(receiptSha256,parentManifestSha256) {
  assert(validSha(receiptSha256) && (parentManifestSha256===null || validSha(parentManifestSha256)),
    'swiss_final_registry_scope');
  return `dl30-swiss-final-${receiptSha256}-${parentManifestSha256??'initial'}.json`;
}

async function findManifest(db,name) {
  const prefix=Buffer.from(JSON.stringify({format:catalogueFormat,name}).slice(0,-1)+',');
  const {rows}=await sql`SELECT body,sha256 FROM public.research_artifacts
    WHERE octet_length(body)<=4096 AND substring(body FROM 1 FOR ${prefix.length})=${prefix} LIMIT 2`.execute(db);
  assert(rows.length<=1,'swiss_final_registry_duplicate');
  if (!rows.length) return null;
  const [{body,sha256}]=rows;
  assert.equal(sha(body),sha256,'swiss_final_registry_index_changed');
  const item=parse(body);
  assert(item.format===catalogueFormat && item.name===name && item.reportFormat===swissFinalArchiveFormat &&
    validSha(item.sha256),'swiss_final_registry_index_invalid');
  return item.sha256;
}

function verifyBytes(bytes,digest) {
  assert(Buffer.isBuffer(bytes) && bytes.length>0 && bytes.length<=artifactLimit,'swiss_final_registry_artifact_size');
  assert.equal(sha(bytes),digest,'swiss_final_registry_artifact_changed');
}

async function store(db,digest,bytes) {
  verifyBytes(bytes,digest);
  await sql`INSERT INTO public.research_artifacts(sha256,body) VALUES(${digest},${bytes})
    ON CONFLICT (sha256) DO NOTHING`.execute(db);
}

export function swissFinalArchiveRegistry(db,mode) {
  assert(['restore','share'].includes(mode),'swiss_final_registry_mode');
  return {
    mode,
    find:(receipt,parent)=>findManifest(db,nameFor(receipt,parent)),
    async read(digest) {
      assert(validSha(digest),'swiss_final_registry_reference');
      const {rows:[row]}=await sql`SELECT body FROM public.research_artifacts WHERE sha256=${digest}`.execute(db);
      assert(row,'swiss_final_registry_artifact_missing');
      verifyBytes(row.body,digest);
      return row.body;
    },
    async publish(receipt,parent,digest,bytes,loadBody) {
      assert(mode==='share' && validSha(digest),'swiss_final_registry_publish_scope');
      const name=nameFor(receipt,parent);
      verifyBytes(bytes,digest);
      const manifest=parse(bytes);
      assert(manifest.format===swissFinalArchiveFormat && manifest.receiptSha256===receipt &&
        (manifest.parentManifestSha256??null)===parent && Array.isArray(manifest.pages),'swiss_final_registry_manifest_scope');
      const pageDigests=[...new Set(manifest.pages.map(page=>page.bodySha256))];
      assert(pageDigests.every(validSha),'swiss_final_registry_page_reference');
      await db.transaction().execute(async tx=>{
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${name},0))`.execute(tx);
        const existing=await findManifest(tx,name);
        if (existing) {
          assert.equal(existing,digest,'swiss_final_registry_publication_conflict');
          return;
        }
        for (const pageDigest of pageDigests) await store(tx,pageDigest,await loadBody(pageDigest));
        await store(tx,digest,bytes);
        const entry=Buffer.from(JSON.stringify({format:catalogueFormat,name,reportFormat:swissFinalArchiveFormat,sha256:digest}));
        await store(tx,sha(entry),entry);
      });
    }
  };
}
