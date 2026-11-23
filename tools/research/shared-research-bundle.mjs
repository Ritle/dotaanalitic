import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {promisify} from 'node:util';

const format = 'shared-research-bundle-v1';
const maxObjectBytes = 16 * 1024 * 1024;
const validSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,198}\.json$/.test(value);
const validDestination = value => typeof value === 'string' && /^\.tools\/[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);
const [action, target, destination, ...extra] = process.argv.slice(2);
assert(!extra.length && (
  action === 'publish' && target && destination === undefined ||
  action === 'restore' && (validSha(target) || validName(target)) && validDestination(destination)
), 'Usage: shared-research-bundle publish SPEC.json | restore NAME.json|SHA256 .tools/NEW_DIRECTORY');

const cli = process.env.RESEARCH_ARTIFACT_CLI ?? 'tools/research/shared-research-artifact.mjs';
assert(/^tools\/research\/shared-research-artifact(?:-[a-z0-9-]+)?\.mjs$/.test(cli),'Invalid artifact CLI path');
const exec = promisify(execFile);
const run = async (...args) => {
  try {
    const {stdout} = await exec(process.execPath,[cli,...args],{timeout:120000,windowsHide:true});
    return JSON.parse(stdout);
  } catch (error) {
    throw Error(String(error.stderr || error.code || error.name).trim().slice(0,300));
  }
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fileSha = async path => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};

function validatePath(path) {
  assert(typeof path === 'string' && path.length <= 220 && !path.includes('\\'),'Invalid bundle file path');
  for (const part of path.split('/')) {
    assert((part === '.tools' || /^[a-zA-Z0-9_]([a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?$/.test(part)) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) &&
      !/^(?:node_modules|private-owner|credentials?|secrets?|tokens?|access\.json)(?:\.|$)/i.test(part),
    'Invalid bundle path component');
  }
  assert(/\.(?:json|jsonl|ndjson|csv|tsv|parquet|mjs|cjs|js|ts|py|md|txt|toml|ya?ml)$/i.test(path),
    'Bundle files must be explicit research inputs, reports or code');
}

function validate(bundle, stored) {
  assert(bundle?.format === format && validName(bundle.name) &&
    typeof bundle.sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(bundle.sourceCommit) &&
    Array.isArray(bundle.command) && bundle.command.length > 0 &&
    bundle.command.every(arg => typeof arg === 'string' && arg.length > 0 && arg.length <= 400 && !/[\x00-\x1f]/.test(arg)) &&
    Array.isArray(bundle.files) && bundle.files.length > 0 && bundle.files.length <= 1000,'Invalid bundle specification');
  const paths = new Set();
  for (const file of bundle.files) {
    validatePath(file.path);
    assert(validSha(file.sha256) && (!stored || (validSha(file.storedSha256) && Number.isSafeInteger(file.bytes) &&
      file.bytes > 0 && (file.bytes > maxObjectBytes ? file.kind === 'multipart' :
        file.kind === 'direct' && file.storedSha256 === file.sha256))),'Invalid bundle file reference');
    const path = file.path.toLowerCase();
    assert(!paths.has(path),'Duplicate bundle path');
    paths.add(path);
  }
  for (const path of paths) {
    const parts = path.split('/');
    while (parts.length > 1) {
      parts.pop();
      assert(!paths.has(parts.join('/')),'Conflicting bundle paths');
    }
  }
}

const tempRoot = await realpath('.tools');
assert((await lstat('.tools')).isDirectory(),'Expected a local .tools directory');
function stagingFolder() {
  return mkdtemp(join(tempRoot,'research-bundle-'));
}
async function cleanStage(stage) {
  assert(dirname(stage) === tempRoot,'Unexpected bundle staging path');
  await rm(stage,{recursive:true,force:true});
}

async function publish() {
  const spec = JSON.parse(await readFile(target,'utf8'));
  validate(spec,false);
  const files = [];
  const root = await realpath('.');
  for (const entry of spec.files) {
    const original = resolve(root,entry.path);
    const info = await lstat(original);
    assert(info.isFile() && info.size > 0 && await realpath(original) === original,'Expected a regular local bundle input');
    assert.equal(await fileSha(original),entry.sha256,'Bundle input SHA-256 mismatch: '+entry.path);
    files.push({path:entry.path,sha256:entry.sha256,bytes:info.size});
  }
  const uploaded = new Map();
  for (const file of files) {
    const large = file.bytes > maxObjectBytes;
    if (!uploaded.has(file.sha256)) {
      const r = await run(large?'put-large':'put',file.sha256,file.path);
      const storedSha256 = large?r.manifestSha256:r.sha256;
      assert(r.sha256 === file.sha256 && r.bytes === file.bytes && validSha(storedSha256),'Unexpected artifact CLI response');
      uploaded.set(file.sha256,storedSha256);
    }
    file.kind = large?'multipart':'direct';
    file.storedSha256 = uploaded.get(file.sha256);
  }
  const bundle = {format,name:spec.name,sourceCommit:spec.sourceCommit,command:spec.command,files};
  const body = Buffer.from(JSON.stringify(bundle,null,2)+'\n');
  const stage = await stagingFolder();
  try {
    const saved = join(stage,spec.name);
    await writeFile(saved,body,{flag:'wx'});
    const published = await run('publish-report',sha(body),saved);
    console.log(JSON.stringify({...published,files:files.length}));
  } finally {
    await cleanStage(stage);
  }
}

async function restore() {
  const stage = await stagingFolder();
  try {
    const manifestPath = join(stage,'bundle.json');
    await run(validSha(target)?'get':'get-report',target,manifestPath);
    const body = await readFile(manifestPath);
    const bundle = JSON.parse(body.toString('utf8'));
    validate(bundle,true);
    if (validName(target)) assert.equal(bundle.name,target,'Bundle name mismatch');
    const restored = join(stage,'files');
    for (const file of bundle.files) {
      const path = join(restored,file.path);
      await mkdir(dirname(path),{recursive:true});
      await run(file.kind==='multipart'?'get-large':'get',file.storedSha256,path);
      assert.equal((await lstat(path)).size,file.bytes,'Restored file size mismatch');
      assert.equal(await fileSha(path),file.sha256,'Restored file SHA-256 mismatch');
    }
    const output = resolve(destination);
    await mkdir(output);
    try {
      await rename(restored,join(output,'files'));
    } catch (error) {
      await rmdir(output).catch(() => {});
      throw error;
    }
    console.log(JSON.stringify({status:'restored',sha256:sha(body),files:bundle.files.length,
      sourceCommit:bundle.sourceCommit,workdir:destination+'/files',command:bundle.command}));
  } finally {
    await cleanStage(stage);
  }
}

try {
  if (action === 'publish') await publish();
  else await restore();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
