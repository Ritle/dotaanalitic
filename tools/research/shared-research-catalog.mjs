import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {link, lstat, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';

const format = 'shared-research-file-catalog-v1';
const validSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validPc = value => value === 'pc1' || value === 'pc2';
const readJson = async path => JSON.parse(await readFile(path,'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceKey = path => path.replaceAll('\\','/').replace(/^\.\//,'').toLowerCase();
const summarize = rows => ({files:rows.length,bytes:rows.reduce((sum,row)=>sum+row.bytes,0)});
const locationTypes = ['direct','multipart','gzip'];

function checkLocation(location,digest) {
  assert(locationTypes.includes(location?.kind) && validSha(location.storedSha256) &&
    (location.kind !== 'direct' || location.storedSha256 === digest),'Invalid registry locator');
}

async function build([pc1Path,pc2Path,output,...extra]) {
  assert(pc1Path && pc2Path && output && !extra.length,'Usage: shared-research-catalog build PC1_PLAN PC2_PLAN OUTPUT.json');
  const plans = await Promise.all([pc1Path,pc2Path].map(path=>readFile(path)));
  const files = new Map();
  const paths = new Map();
  const sources = plans.map((bytes,index) => {
    const plan = JSON.parse(bytes.toString('utf8'));
    assert(plan.format === 'research-inventory-transfer-v1' && plan.pc === 'pc'+(index+1) &&
      validSha(plan.inventorySha256) && plan.mode === 'plan' && Array.isArray(plan.files),'Expected a fresh plan for each PC');
    for (const item of plan.files) {
      assert(validSha(item.sha256) && Number.isSafeInteger(item.bytes) && item.bytes >= 0 &&
        Array.isArray(item.paths) && item.paths.length > 0,'Invalid file inventory row');
      const file = files.get(item.sha256) ?? {sha256:item.sha256,bytes:item.bytes,sourcePaths:[],location:null};
      assert.equal(file.bytes,item.bytes,'File sizes disagree for the same SHA-256');
      if (item.exclusion) file.exclusion = item.exclusion;
      if (item.location) {
        checkLocation(item.location,item.sha256);
        if (!file.location || locationTypes.indexOf(item.location.kind) < locationTypes.indexOf(file.location.kind)) {
          file.location = item.location;
        }
      }
      for (const path of item.paths) {
        assert(typeof path === 'string' && path.length > 0,'Invalid inventory path');
        const key = plan.pc+'/'+sourceKey(path);
        const seen = paths.get(key);
        assert(seen === undefined || seen === item.sha256,'One path has multiple SHA-256 values on the same PC');
        if (seen === undefined) file.sourcePaths.push({pc:plan.pc,path});
        paths.set(key,item.sha256);
      }
      files.set(item.sha256,file);
    }
    return {pc:plan.pc,planSha256:sha(bytes),inventorySha256:plan.inventorySha256};
  });
  const rows = [...files.values()].sort((a,b)=>a.sha256.localeCompare(b.sha256));
  for (const file of rows) if (file.exclusion) file.location = null;
  const available = summarize(rows.filter(file=>file.location));
  const pending = summarize(rows.filter(file=>!file.location && !file.exclusion));
  const excluded = summarize(rows.filter(file=>file.exclusion));
  const body = Buffer.from(JSON.stringify({format,checkedAt:new Date().toISOString(),sources,available,pending,excluded,files:rows},null,2)+'\n');
  await writeFile(output,body,{flag:'wx'});
  console.log(JSON.stringify({output,sha256:sha(body),available,pending,excluded}));
}

async function restore([catalogPath,pc,path,output,...extra]) {
  assert(catalogPath && validPc(pc) && path && output && !extra.length,
    'Usage: shared-research-catalog restore CATALOG.json pc1|pc2 SOURCE_PATH NEW_FILE');
  const catalog = await readJson(catalogPath);
  assert(catalog.format === format && Array.isArray(catalog.files),'Invalid research file catalog');
  const matches = catalog.files.filter(file=>file.sourcePaths.some(ref=>ref.pc===pc && sourceKey(ref.path)===sourceKey(path)));
  assert.equal(matches.length,1,'Source path not found or ambiguous');
  const [file] = matches;
  assert(file.location && !file.exclusion && validSha(file.sha256) && Number.isSafeInteger(file.bytes) && file.bytes>0,
    'Research file is unavailable from the shared registry');
  checkLocation(file.location,file.sha256);
  const dest = resolve(output);
  const exists = await lstat(dest).catch(error => {if (error.code!=='ENOENT') throw error;});
  assert(!exists,'Restore destination already exists');
  const parent = dirname(dest);
  const stage = await mkdtemp(join(parent,'.research-restore-'));
  try {
    const stored = join(stage,'stored');
    const cli = process.env.RESEARCH_ARTIFACT_CLI ?? 'tools/research/shared-research-artifact.mjs';
    assert(/^tools\/research\/shared-research-artifact(?:-[a-z0-9-]+)?\.mjs$/.test(cli),'Invalid artifact CLI path');
    const {kind,storedSha256} = file.location;
    const exec = promisify(execFile);
    await exec(process.execPath,[cli,kind==='multipart'?'get-large':'get',storedSha256,stored],{timeout:120000,windowsHide:true});
    let restored = stored;
    if (kind === 'gzip') {
      const bytes = gunzipSync(await readFile(stored),{maxOutputLength:file.bytes});
      restored = join(stage,'restored');
      await writeFile(restored,bytes,{flag:'wx'});
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(restored)) hash.update(chunk);
    assert((await lstat(restored)).size===file.bytes && hash.digest('hex')===file.sha256,'Restored file does not match catalog');
    await link(restored,dest);
    console.log(JSON.stringify({status:'restored',pc,path,output,sha256:file.sha256,bytes:file.bytes}));
  } finally {
    assert(dirname(stage)===parent,'Unexpected restore staging path');
    await rm(stage,{recursive:true,force:true});
  }
}

const [action,...args] = process.argv.slice(2);
try {
  if (action === 'build') await build(args);
  else if (action === 'restore') await restore(args);
  else assert.fail('Expected build or restore');
} catch (error) {
  console.error(String(error.stderr || error.message).trim().slice(0,300));
  process.exitCode = 1;
}
