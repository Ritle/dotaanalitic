import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {link, mkdtemp, open, rmdir, unlink, writeFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import pg from 'pg';
import {sha} from './exposure-ledger-core.mjs';

const maxBytes = 16 * 1024 * 1024;
const partBytes = 8 * 1024 * 1024;
const multipartFormat = 'shared-research-multipart-v1';
const indexPrefix = Buffer.from('{"format":"shared-research-report-v1",');
const validSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}\.json$/.test(value);
const validFormat = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(value);
const [action, digest, path, ...extra] = process.argv.slice(2);
assert((action === 'list-reports' && digest === undefined) ||
  (action === 'get-report' && validName(digest) && path && !extra.length) ||
  (['put', 'get', 'publish-report', 'put-large', 'get-large'].includes(action) && validSha(digest) && path && !extra.length),
  'usage: shared-research-artifact list-reports | get-report NAME LOCAL_FILE | put|get|publish-report|put-large|get-large SHA256 LOCAL_FILE');
const value = process.env.RESEARCH_DATABASE_URL;
assert(value && URL.canParse(value), 'Valid RESEARCH_DATABASE_URL required');
const url = new URL(value);
assert(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname && url.pathname.length > 1,
  'Expected an explicit registry database host and name');

async function readInput() {
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    assert(info.isFile() && info.size > 0 && info.size <= maxBytes, 'Expected a regular file of at most 16 MiB');
    const bytes = await handle.readFile();
    assert(bytes.length > 0 && bytes.length <= maxBytes, 'Invalid artifact size');
    assert.equal(sha(bytes), digest, 'Artifact does not match the expected SHA-256');
    return bytes;
  } finally {
    await handle.close();
  }
}

async function saveOutput(write) {
  const dir = await mkdtemp(join(dirname(path), '.research-download-'));
  const staged = join(dir, 'complete');
  try {
    await write(staged);
    await link(staged, path);
  } finally {
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
}

const db = new pg.Client({connectionString: url.toString(), connectionTimeoutMillis: 8000, statement_timeout: 30000});
const store = (id, bytes) => db.query(
  'INSERT INTO public.research_artifacts(sha256, body) VALUES($1, $2) ON CONFLICT (sha256) DO NOTHING',
  [id, bytes]
);

async function listReports() {
  const {rows} = await db.query(`
    SELECT sha256, body, stored_at FROM public.research_artifacts
    WHERE substring(body FROM 1 FOR $1) = $2 AND octet_length(body) <= 4096
    ORDER BY stored_at DESC, sha256
  `, [indexPrefix.length, indexPrefix]);
  return rows.map(row => {
    assert.equal(sha(row.body),row.sha256,'Report catalogue digest mismatch');
    const item = JSON.parse(row.body.toString('utf8'));
    assert(validName(item.name) && validFormat(item.reportFormat) && validSha(item.sha256),'Invalid report catalogue entry');
    return {name:item.name,reportFormat:item.reportFormat,sha256:item.sha256,publishedAt:row.stored_at.toISOString()};
  });
}

async function readStored(expected) {
  const {rows} = await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1', [expected]);
  assert(rows.length === 1, 'No artifact found for this SHA-256');
  const body = rows[0].body;
  assert(Buffer.isBuffer(body) && body.length > 0 && body.length <= maxBytes, 'Invalid stored artifact size');
  assert.equal(sha(body), expected, 'Downloaded artifact does not match the expected SHA-256');
  return body;
}

async function download(expected) {
  const body = await readStored(expected);
  await saveOutput(staged => writeFile(staged, body, {flag:'wx', mode:0o600, flush:true}));
  console.log(JSON.stringify({status:'downloaded',sha256:expected,bytes:body.length}));
}

async function putLarge() {
  const input = await open(path, 'r');
  try {
    const info = await input.stat();
    assert(info.isFile() && Number.isSafeInteger(info.size) && info.size > maxBytes,
      'Expected a regular file larger than 16 MiB');
    const hash = createHash('sha256');
    const parts = [];
    let size = 0;
    await db.query('BEGIN');
    for await (const bytes of createReadStream(path, {fd:input.fd, autoClose:false, highWaterMark:partBytes})) {
      hash.update(bytes);
      size += bytes.length;
      const id = sha(bytes);
      await store(id, bytes);
      parts.push({sha256:id, bytes:bytes.length});
    }
    assert.equal(size,info.size,'File size changed while uploading');
    assert.equal(hash.digest('hex'),digest,'Large file does not match the expected SHA-256');
    const manifest = Buffer.from(JSON.stringify({format:multipartFormat,sha256:digest,bytes:size,parts}));
    assert(manifest.length <= maxBytes,'Large-file manifest exceeds the registry limit');
    const manifestSha256 = sha(manifest);
    const result = await store(manifestSha256, manifest);
    await db.query('COMMIT');
    console.log(JSON.stringify({status:result.rowCount === 1 ? 'stored' : 'already_stored',
      sha256:digest,manifestSha256,bytes:size,parts:parts.length}));
  } finally {
    await input.close();
  }
}

async function getLarge() {
  const manifest = JSON.parse((await readStored(digest)).toString('utf8'));
  assert(manifest?.format === multipartFormat && validSha(manifest.sha256) &&
    Number.isSafeInteger(manifest.bytes) && manifest.bytes > maxBytes && Array.isArray(manifest.parts) &&
    manifest.parts.every(part => validSha(part?.sha256) && Number.isInteger(part.bytes) && part.bytes > 0 && part.bytes <= partBytes) &&
    manifest.parts.reduce((total,part) => total + part.bytes,0) === manifest.bytes,'Invalid large-file manifest');
  const hash = createHash('sha256');
  await saveOutput(async staged => {
    const file = await open(staged, 'wx', 0o600);
    try {
      for (const part of manifest.parts) {
        const bytes = await readStored(part.sha256);
        assert.equal(bytes.length,part.bytes,'Part size does not match the manifest');
        hash.update(bytes);
        await file.writeFile(bytes);
      }
      assert.equal(hash.digest('hex'),manifest.sha256,'Reassembled file does not match the expected SHA-256');
      await file.sync();
    } finally {
      await file.close();
    }
  });
  console.log(JSON.stringify({status:'downloaded',sha256:manifest.sha256,manifestSha256:digest,
    bytes:manifest.bytes,parts:manifest.parts.length}));
}

try {
  const bytes = ['put','publish-report'].includes(action) ? await readInput() : null;
  await db.connect();
  if (action === 'list-reports') {
    console.log(JSON.stringify({reports:await listReports()},null,2));
  } else if (action === 'get-report') {
    const entry = (await listReports()).find(report => report.name === digest);
    assert(entry,'No published report found with that name');
    await download(entry.sha256);
  } else if (action === 'publish-report') {
    const name = basename(path), reportFormat = JSON.parse(bytes.toString('utf8')).format;
    assert(validName(name) && validFormat(reportFormat) && reportFormat !== 'shared-research-report-v1','Invalid named JSON report');
    const entry = Buffer.from(JSON.stringify({format:'shared-research-report-v1',name,reportFormat,sha256:digest}));
    await db.query('BEGIN');
    if(name.startsWith('dota-team-player-catalogue-')){
      const {catalogueWriterLock,catalogueFormat}=await import('../../packages/db/dist/index.js');
      assert.equal(reportFormat,catalogueFormat,'Reserved catalogue name');
      await db.query('SELECT pg_advisory_xact_lock($1::bigint)',[catalogueWriterLock]);
      const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"dota-team-player-catalogue-');
      const prior=await db.query('SELECT 1 FROM public.research_artifacts WHERE CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR $1) END=$2 LIMIT 1',[prefix.length,prefix]);
      if(prior.rowCount){
        const replay=await db.query('SELECT 1 FROM public.research_artifacts WHERE sha256=$1',[sha(entry)]);
        assert(replay.rowCount===1,'Existing catalogue: publish local changes with shared-entity-catalogue.mjs sync pc1|pc2');
      }
    }
    await store(digest,bytes);
    const result = await store(sha(entry),entry);
    await db.query('COMMIT');
    console.log(JSON.stringify({status:result.rowCount === 1 ? 'published' : 'already_published',name,sha256:digest,bytes:bytes.length}));
  } else if (action === 'put') {
    const result = await store(digest,bytes);
    console.log(JSON.stringify({status: result.rowCount === 1 ? 'stored' : 'already_stored', sha256: digest, bytes: bytes.length}));
  } else if (action === 'put-large') {
    await putLarge();
  } else if (action === 'get-large') {
    await getLarge();
  } else {
    await download(digest);
  }
} catch (error) {
  if (error.code === 'ERR_ASSERTION') console.error(error.message);
  else console.error('Artifact operation failed: ' + (/^[A-Z0-9_]{2,24}$/.test(error.code ?? '') ? error.code : 'connection_or_query_error'));
  process.exitCode = 1;
} finally {
  await db.end();
}
