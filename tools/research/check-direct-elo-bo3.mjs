import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rmdir,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {assessSynthetic,demoInput,frozenSpec,specSha256} from './direct-elo-bo3-assessment.mjs';

const root=new URL('../../',import.meta.url);
const manifestFile=new URL('docs/evidence/s3-09-direct-elo-bo3-executable.json',root);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const encode=value=>JSON.stringify(value,null,2)+'\n';

async function executableManifest() {
  await frozenSpec();
  // Reuse the existing inventory of executable prediction/contracts files and installed Zod.
  const directory=await mkdtemp(join(tmpdir(),'direct-elo-bo3-'));
  const path=join(directory,'inventory.json');
  try {
    execFileSync(process.execPath,[fileURLToPath(new URL('tools/research/series-candidate-manifest.mjs',root)),'create',path],{windowsHide:true});
    const inventory=JSON.parse(await readFile(path));
    const extra=['tools/research/check-direct-elo-bo3.mjs','tools/research/direct-elo-bo3-assessment.mjs',
      'tools/research/direct-elo-bo3-spec.mjs','tools/research/series-release-scope.mjs','tools/research/series-validation-policy.json',
      'packages/analytics/dist/forecast-metrics.js','packages/analytics/package.json','docs/evidence/s3-09-direct-elo-bo3-spec.json'];
    const files=await Promise.all(extra.map(async path=>({path,sha256:sha(await readFile(new URL(path,root)))})));
    return {format:'direct-elo-bo3-executable-v1',scope:'synthetic_metric_assessment_from_precomputed_elo_difference',
      candidateId:'direct-player-mean-elo-bo3-v1',specSha256,deployable:false,
      runtime:{...inventory.runtime,nodeOptionsSha256:sha(JSON.stringify([process.execArgv,process.env.NODE_OPTIONS??'']))},
      dependencyVersions:inventory.dependencyVersions,files:[...inventory.files,...files]};
  } finally {
    await unlink(path).catch(error=>{if(error.code!=='ENOENT') throw error;});
    await rmdir(directory);
  }
}

const [mode,...extra]=process.argv.slice(2);
assert(mode && !extra.length,'usage: check-direct-elo-bo3.mjs --demo | SYNTHETIC_INPUT.json | --verify | --manifest');
const manifest=encode(await executableManifest()),manifestSha256=sha(manifest);
if(mode==='--manifest') process.stdout.write(manifest);
else {
  assert(await readFile(manifestFile,'utf8')===manifest,'frozen executable or runtime differs');
  if(mode==='--verify') console.log(manifestSha256);
  else {
    const input=mode==='--demo'?Buffer.from(encode(demoInput())):await readFile(mode);
    const report=await assessSynthetic(JSON.parse(input));
    process.stdout.write(encode({...report,inputSha256:sha(input),manifestSha256}));
  }
}
