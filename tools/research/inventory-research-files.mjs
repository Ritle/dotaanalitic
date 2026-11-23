import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, readdir, writeFile} from 'node:fs/promises';
import {basename, extname} from 'node:path';
import pg from 'pg';

const [pc, output, mode, ...extra] = process.argv.slice(2);
assert(/^pc[12]$/.test(pc) && /^\.tools\/[a-zA-Z0-9._-]+\.json$/.test(output) &&
  (mode === undefined || mode === '--offline') && extra.length === 0,
  'Usage: node tools/research/inventory-research-files.mjs pc1|pc2 .tools/REPORT.json [--offline]');

const toolScope = /^(?:s3-?0[49]|blast-ix|wallachia|draft-lab|series-|h2-|four-edition)/i;
const skipped = /(?:pgdata|node_modules|^\.git$|^\.|^__pycache__$|(?:^|[-_])(?:venv|cache|tamper|synthetic|runtime|key|credentials?|secrets?|tokens?)(?:[-_.]|$)|^private-owner$|^access\.json$)/i;
const extensions = new Set(['.json', '.jsonl', '.ndjson', '.csv', '.tsv', '.gz', '.zip', '.rar', '.7z', '.dump', '.backup', '.parquet']);
const files = [];
const errors = [];
const absentRoots = [];

async function walk(path, filter = () => true) {
  for (const entry of await readdir(path, {withFileTypes:true})) {
    if (entry.isSymbolicLink() || skipped.test(entry.name) || !filter(entry.name)) continue;
    const child = path + '/' + entry.name;
    try {
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) await inspect(child);
    } catch (error) {
      errors.push({path:child, reason:error.code ?? error.message});
    }
  }
}

async function inspect(path) {
  if (!extensions.has(extname(path).toLowerCase()) && !/\/s304-dl30-stage-[^/]+\/(?:calendar|valve|opendota|editions)$/.test(path)) return;
  if (path === output || /^research-file-inventory-/i.test(basename(path))) return;
  const before = await lstat(path);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const after = await lstat(path);
  assert(before.size === after.size && before.mtimeMs === after.mtimeMs, 'file_changed_during_scan');
  files.push({path, bytes:before.size, sha256:hash.digest('hex')});
}

for (const [root, filter] of [
  ['docs/evidence', name => toolScope.test(name)],
  ['reports'],
  ['.tools', name => toolScope.test(name)],
  ['.', name => /^(?:draftlab-|wallachia-|s3-09-|four-edition-).+\.(?:zip|rar|7z)$/i.test(name)],
]) {
  try {
    assert((await lstat(root)).isDirectory(), 'inventory_root_must_be_a_directory: ' + root);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    absentRoots.push(root);
    continue;
  }
  await walk(root, filter);
}

const unique = new Map(files.map(file => [file.sha256, file.bytes]));
const registered = new Set();
if (mode !== '--offline') {
  const connection = new URL(process.env.RESEARCH_DATABASE_URL);
  assert(['localhost', '127.0.0.1', '[::1]'].includes(connection.hostname) && connection.port === '55433',
    'Expected the private registry through a local SSH tunnel on port 55433');
  const client = new pg.Client({connectionString:connection.toString(),connectionTimeoutMillis:8000,statement_timeout:20000});
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const {sha256} of (await client.query('SELECT sha256 FROM public.research_artifacts')).rows) registered.add(sha256);
  } finally {
    await client.end();
  }
}
const countBytes = entries => ({files:entries.length, bytes:entries.reduce((sum, [, bytes]) => sum + bytes, 0)});
const uniqueEntries = [...unique];
const missing = mode === '--offline' ? null : uniqueEntries.filter(([sha]) => !registered.has(sha));
const stats = {
  occurrences:countBytes(files.map(({path,bytes}) => [path, bytes])),
  unique:countBytes(uniqueEntries),
  registered:missing === null ? null : countBytes(uniqueEntries.filter(([sha]) => registered.has(sha))),
  missing:missing === null ? null : countBytes(missing),
  missingOver16MiB:missing === null ? null : countBytes(missing.filter(([, bytes]) => bytes > 16 * 1024 * 1024)),
  emptyUnique:uniqueEntries.filter(([, bytes]) => bytes === 0).length,
};
files.sort((left,right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
const report = {format:'research-file-inventory-v1', pc, checkedAt:new Date().toISOString(),
  registryChecked:mode !== '--offline', stats, absentRoots, errors,
  files:files.map(file => ({...file, inRegistry:missing === null ? null : registered.has(file.sha256)}))};
await writeFile(output, JSON.stringify(report,null,2) + '\n', {flag:'wx'});
console.log(JSON.stringify({output, stats, absentRoots, errors:errors.length}));
if (errors.length) process.exitCode = 1;
