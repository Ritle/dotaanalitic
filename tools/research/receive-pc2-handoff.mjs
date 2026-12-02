import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {link, mkdir, mkdtemp, open, readFile, rmdir, unlink, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import pg from 'pg';

const manifestId = 'a48bb08879329126c1b6ae19e1970cfcf24caef94b15dfb200fb9fd2c5dfc0b3';
const archiveId = 'ccc9c8552dc2e5fa81de3a5172a0b26a1bd9b8ff635bcef74a7073b0ec45ca67';
const archiveSize = 110282723;
const hash = data => createHash('sha256').update(data).digest('hex');

async function load(id, size) {
  const {rows} = await client.query(
    'SELECT encode(body,\'base64\') AS bytes FROM public.research_artifacts WHERE sha256=$1 AND octet_length(body) <= $2',
    [id, size]);
  assert.equal(rows.length, 1, 'Missing registry object');
  const bytes = Buffer.from(rows[0].bytes, 'base64');
  assert.equal(hash(bytes), id, 'Invalid registry object');
  return bytes;
}

async function readPart(cache, part) {
  const path = join(cache, part.sha256);
  try {
    const bytes = await readFile(path);
    if (bytes.length === part.bytes && hash(bytes) === part.sha256) return bytes;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const bytes = await load(part.sha256, part.bytes);
  assert.equal(bytes.length, part.bytes);
  await writeFile(path, bytes, {mode:0o600});
  return bytes;
}

async function receive(output) {
  await client.connect();
  const manifest = JSON.parse((await load(manifestId, 8192)).toString('utf8'));
  assert.equal(manifest.format, 'shared-research-multipart-v1');
  assert.equal(manifest.sha256, archiveId);
  assert.equal(manifest.bytes, archiveSize);
  assert.equal(manifest.parts.length, 14);
  const cache = output + '.parts';
  await mkdir(cache, {mode:0o700, recursive:true});
  const temp = await mkdtemp(join(dirname(output), '.pc2-receive-'));
  const assembled = join(temp, 'archive');
  try {
    const file = await open(assembled, 'wx', 0o600);
    const digest = createHash('sha256');
    let total = 0;
    try {
      for (const [index, part] of manifest.parts.entries()) {
        assert(/^[0-9a-f]{64}$/.test(part.sha256));
        assert(Number.isSafeInteger(part.bytes) && part.bytes > 0 && part.bytes <= 8 * 1024 * 1024);
        const bytes = await readPart(cache, part);
        digest.update(bytes);
        total += bytes.length;
        await file.writeFile(bytes);
        console.log('Verified ' + (index + 1) + '/' + manifest.parts.length);
      }
      assert.equal(total, archiveSize);
      assert.equal(digest.digest('hex'), archiveId);
      await file.sync();
    } finally { await file.close(); }
    await link(assembled, output);
    console.log(JSON.stringify({bytes:total, sha256:archiveId, manifest:manifestId}));
  } finally { await unlink(assembled).catch(e => { if (e.code !== 'ENOENT') throw e; }); await rmdir(temp); }
}

const client = new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL, connectionTimeoutMillis:10000});
client.on('error', () => {});
try {
  assert(process.env.RESEARCH_DATABASE_URL && process.argv.length === 3, 'Expected registry URL and output path');
  await receive(resolve(process.argv[2]));
} catch (error) {
  console.error('Download failed (' + (error.code ?? 'verification') + '). Verified parts are retained for retry.');
  process.exitCode = 1;
} finally { await client.end().catch(() => {}); }
