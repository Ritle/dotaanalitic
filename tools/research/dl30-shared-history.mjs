import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import pg from 'pg';
import manifest from '../../docs/evidence/dl30-bo3-history-r1.json' with {type:'json'};
import feedManifest from '../../docs/evidence/dl30-bo3-history-r2.json' with {type:'json'};

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export const historyRevision=manifest;
export const feedHistoryRevision=feedManifest;
export function resolveHistoryRevision(digest){
  const revision=[manifest,feedManifest].find(item=>item.artifactSha256===digest);
  assert(revision,'unregistered BO3 history digest');
  return revision;
}

export async function readPinnedHistory(url,revision){
  return decodeHistory(await readRegistryBlob(url,revision.artifactSha256,revision.compressedBytes),revision);
}
export const historyCache='.tools/dl30-preparation-history-r1.json.gz';

export async function readRegistryBlob(url,digest,maxBytes) {
  assert(url && /^[a-f0-9]{64}$/.test(digest));
  const db=new pg.Client({connectionString:url,connectionTimeoutMillis:5000,statement_timeout:15000,
    options:'-c default_transaction_read_only=on'});
  try {
    await db.connect();
    const {rows:[row]}=await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1 AND octet_length(body)<=$2',
      [digest,maxBytes]);
    assert(row && hash(row.body)===digest,'shared artifact missing or digest mismatch');
    return row.body;
  } finally { await db.end(); }
}

export function decodeHistory(bytes, revision=manifest) {
  assert(bytes.length===revision.compressedBytes && hash(bytes)===revision.artifactSha256,'invalid compressed history');
  const raw=gunzipSync(bytes,{maxOutputLength:revision.bytes});
  assert(raw.length===revision.bytes && hash(raw)===revision.jsonSha256,'invalid history bytes');
  const data=JSON.parse(raw);
  assert(data.format==='dl30-bo3-preparation-history-v1' && data.history.syntheticOnly===false &&
    data.history.maps.length===revision.maps && data.history.identities.length===revision.identityEvidence);
  return data;
}

export async function loadSharedHistory({url,loadBlob=readRegistryBlob,loadCache=()=>readFile(historyCache),rebuild}) {
  if (url) {
    try { return decodeHistory(await loadBlob(url,manifest.artifactSha256,manifest.compressedBytes)); }
    catch (error) {
      if (!['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','ENOTFOUND','EAI_AGAIN'].includes(error.code)
        && error.message!=='timeout expired') throw error;
    }
  }
  try { return decodeHistory(await loadCache()); }
  catch (error) { if (error.code!=='ENOENT') throw error; }
  const data=await rebuild();
  assert.equal(hash(Buffer.from(JSON.stringify(data))),manifest.jsonSha256,'local reconstruction differs from the registry revision');
  return data;
}
