import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat, readFile, realpath, writeFile} from 'node:fs/promises';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';
import pg from 'pg';

const [inventory, inventorySha, output, limitArg, gzipManifestSha, ...extra] = process.argv.slice(2);
const validSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validReportPath = value => typeof value === 'string' && /^\.tools\/[a-zA-Z0-9._-]+\.json$/.test(value);
const limit = limitArg === 'plan' ? 0 : Number(limitArg);
assert(validReportPath(inventory) && validSha(inventorySha) && validReportPath(output) &&
  (limitArg === 'plan' || (/^[1-9]\d*$/.test(limitArg) && Number.isSafeInteger(limit))) &&
  (gzipManifestSha === undefined || validSha(gzipManifestSha)) && extra.length === 0,
  'Usage: transfer-research-inventory .tools/INVENTORY.json SHA256 .tools/RESULT.json plan|LIMIT [GZIP_MANIFEST_SHA256]');

const maxBytes = 16 * 1024 * 1024;
try {
  await lstat(output);
  assert.fail('Result file already exists');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = await readFile(inventory);
assert.equal(digest(bytes),inventorySha,'Inventory SHA-256 mismatch');
const manifest = JSON.parse(bytes.toString('utf8'));
assert(manifest.format === 'research-file-inventory-v1' && /^pc[12]$/.test(manifest.pc) &&
  Array.isArray(manifest.files) && Array.isArray(manifest.errors) && !manifest.errors.length,'Invalid or incomplete file inventory');

const root = await realpath('.');
const groups = new Map();
for (const entry of manifest.files) {
  assert(validSha(entry.sha256) && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 &&
    typeof entry.path === 'string' && /^(?:\.tools\/|docs\/evidence\/|reports\/|\.\/[^/]+$)/.test(entry.path) &&
    !entry.path.split('/').includes('..') && !/[\\:\x00-\x1f]/.test(entry.path),'Invalid inventory entry');
  const group = groups.get(entry.sha256) ?? {sha256:entry.sha256,bytes:entry.bytes,paths:[]};
  assert.equal(entry.bytes,group.bytes,'Conflicting inventory file sizes');
  group.paths.push(entry.path);
  if (/\.(?:dump|backup|sql)(?:\.gz)?$/i.test(entry.path)) group.exclusion = 'database_backup';
  groups.set(entry.sha256,group);
}

const url = new URL(process.env.RESEARCH_DATABASE_URL);
assert(['localhost','127.0.0.1','[::1]'].includes(url.hostname) && url.port === '55433','Expected the private registry SSH tunnel');
const db = new pg.Client({connectionString:url.toString(),connectionTimeoutMillis:8000,statement_timeout:60000});
const known = new Map();
const indexPrefix = Buffer.from('{"format":"shared-research-multipart-v1",');
try {
  await db.connect();
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const {rows} = await db.query('SELECT sha256,octet_length(body) AS bytes FROM public.research_artifacts');
  const sizes = new Map(rows.map(row => [row.sha256,row.bytes]));
  for (const [sha256,file] of groups) {
    if (sizes.get(sha256) === file.bytes) known.set(sha256,{kind:'direct',storedSha256:sha256});
  }
  const multipart = await db.query(
    'SELECT sha256,body FROM public.research_artifacts WHERE substring(body FROM 1 FOR $1)=$2 ORDER BY sha256',
    [indexPrefix.length,indexPrefix]
  );
  for (const row of multipart.rows) {
    assert.equal(digest(row.body),row.sha256,'Invalid stored multipart manifest SHA-256');
    const m = JSON.parse(row.body.toString('utf8'));
    if (known.has(m.sha256) || groups.get(m.sha256)?.bytes !== m.bytes || !Array.isArray(m.parts)) continue;
    if (m.parts.every(p => validSha(p?.sha256) && Number.isInteger(p.bytes) && p.bytes > 0 &&
      p.bytes <= maxBytes / 2 && sizes.get(p.sha256) === p.bytes) &&
      m.parts.reduce((total,part) => total + part.bytes,0) === m.bytes) {
      known.set(m.sha256,{kind:'multipart',storedSha256:row.sha256});
    }
  }
  if (gzipManifestSha) {
    const result = await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[gzipManifestSha]);
    assert(result.rows.length === 1 && digest(result.rows[0].body) === gzipManifestSha,'Invalid gzip mapping manifest');
    const mapping = JSON.parse(result.rows[0].body.toString('utf8'));
    assert(mapping.format === 'draft-lab-h2-swiss-input-transfer-v1' && Array.isArray(mapping.files),'Unknown gzip mapping format');
    for (const row of mapping.files.filter(item => item.encoding === 'gzip')) {
      if (!groups.has(row.sha256) || known.has(row.sha256) || !sizes.has(row.storedSha256)) continue;
      const stored = await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[row.storedSha256]);
      const compressed = stored.rows[0].body;
      assert.equal(digest(compressed),row.storedSha256);
      const size = groups.get(row.sha256).bytes;
      const original = gunzipSync(compressed,{maxOutputLength:size});
      assert(original.length === size && digest(original) === row.sha256,'Invalid gzip mapping bytes');
      known.set(row.sha256,{kind:'gzip',storedSha256:row.storedSha256});
    }
  }
} finally {
  await db.end();
}

const exec = promisify(execFile);
const artifactCli = process.env.RESEARCH_ARTIFACT_CLI ?? 'tools/research/shared-research-artifact.mjs';
assert(/^tools\/research\/shared-research-artifact(?:-[a-z0-9-]+)?\.mjs$/.test(artifactCli),'Invalid artifact CLI path');
const pending = [...groups.values()].filter(group => !group.exclusion && !known.has(group.sha256) && group.bytes > 0);
const results = [];
for (const file of pending.slice(0,limit)) {
  let source;
  try {
    for (const path of file.paths) {
      const absolute = resolve(path);
      const stat = await lstat(absolute).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!stat?.isFile() || stat.size !== file.bytes) continue;
      const actual = relative(root,await realpath(absolute));
      assert(actual && !isAbsolute(actual) && !actual.startsWith('..'+sep) && actual !== '..','Inventory path leaves the workspace');
      source = path;
      break;
    }
    assert(source,'No current local copy with the inventoried size');
    const large = file.bytes > maxBytes;
    const {stdout} = await exec(process.execPath, [
      artifactCli,large?'put-large':'put',file.sha256,source
    ]);
    const result = JSON.parse(stdout);
    const locator = large ? result.manifestSha256 : result.sha256;
    assert(result.sha256 === file.sha256 && result.bytes === file.bytes && validSha(locator),'Unexpected upload response');
    known.set(file.sha256,{kind:large?'multipart':'direct',storedSha256:locator});
    results.push({sha256:file.sha256,source,status:result.status});
  } catch (error) {
    results.push({sha256:file.sha256,source,status:'failed',reason:(error.stderr || error.message).trim().slice(0,250)});
  }
}

const files = [...groups.values()].map(group => ({...group,location:known.get(group.sha256) ?? null}));
const available = files.filter(file => file.location && !file.exclusion);
const outstanding = files.filter(file => !file.location && !file.exclusion);
const excluded = files.filter(file => file.exclusion);
const sizeOf = rows => ({files:rows.length,bytes:rows.reduce((sum,row) => sum + row.bytes,0)});
const report = {format:'research-inventory-transfer-v1',pc:manifest.pc,checkedAt:new Date().toISOString(),inventorySha256:inventorySha,
  mode:limit ? 'upload' : 'plan',available:sizeOf(available),outstanding:sizeOf(outstanding),excluded:sizeOf(excluded),
  excludedAlreadyInRegistry:sizeOf(excluded.filter(file => file.location)),results,files};
await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({output,available:report.available,outstanding:report.outstanding,
  excluded:report.excluded,excludedAlreadyInRegistry:report.excludedAlreadyInRegistry,results}));
if (results.some(result => result.status === 'failed')) process.exitCode = 1;
