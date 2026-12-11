import {mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {sha} from './exposure-ledger-core.mjs';
import {readSharedExposure} from './shared-exposure.mjs';

export const h2R4Sha256='c176b2387e204ed47bcdb68d87493e1ed6676b54f70373083cc3c14f8005cae2';
const directory=fileURLToPath(new URL('../../.tools/h2-screen-sources/',import.meta.url));

export function h2SourceArchivePath(digest) {
  assert(/^[a-f0-9]{64}$/.test(digest),'invalid_source_digest');
  return join(directory,digest+'.json');
}

export async function readR4(db) {
  const {rows:[row]}=await db.query('SELECT body FROM research_artifacts WHERE sha256=$1',[h2R4Sha256]);
  return row?.body ?? null;
}

export async function loadScreenSources(needRegistry) {
  if (!process.env.RESEARCH_DATABASE_URL) return {reason:'registry_unavailable'};
  let db,registry,r4;
  try {
    db=new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:30000});
    await db.connect();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (needRegistry) registry=Buffer.from(JSON.stringify(await readSharedExposure(db))+'\n');
    r4=await readR4(db);
    await db.query('COMMIT');
  } catch {
    return {reason:'registry_unavailable'};
  } finally { await db?.end(); }
  if (!r4 || sha(r4)!==h2R4Sha256) return {registry,reason:r4?'r4_digest_mismatch':'r4_unavailable'};
  const {publishArchiveBytes}=await import('./capture-dl30-swiss-final-pages.mjs');
  await mkdir(directory,{recursive:true});
  for (const bytes of [r4,registry].filter(Boolean)) await publishArchiveBytes(h2SourceArchivePath(sha(bytes)),bytes);
  return {registry,r4};
}
