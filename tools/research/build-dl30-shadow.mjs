import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const [target,mode='shadow',...extra]=process.argv.slice(2);
assert(target && ['shadow','schedule','inputs','results'].includes(mode) && !extra.length,'Usage: build-dl30-shadow.mjs NEW_DIRECTORY [shadow|schedule|inputs|results]');
const root=fileURLToPath(new URL('../../',import.meta.url));
if(mode==='inputs'){
  const {frozenSpec}=await import('./direct-elo-bo3-assessment.mjs');
  await frozenSpec();
}
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const {build}=createRequire(web.resolve('vite/package.json'))('esbuild');
const library={shadow:'dl30-shadow-cycle.mjs',schedule:'run-schedule-feed.mjs',inputs:'dl30-feed-inputs.mjs',results:'run-dl30-feed-results.mjs'}[mode];
const launcher=mode==='inputs'?'run-dl30-feed-inputs.mjs':'run-dl30-shadow-cycle.mjs';
const result=await build({absWorkingDir:root,entryPoints:['tools/research/'+library],platform:'node',
  target:'node22',format:'esm',bundle:true,external:['pg'],write:false});
assert.equal(result.outputFiles.length,1);
const files=[[library,result.outputFiles[0].contents]];
if(mode==='inputs'||mode==='shadow')files.push([launcher,await readFile(join(root,'tools/research',launcher))]);
if(mode!=='shadow'){
  const support=mode==='results'?['feed-bo3-results.sql','install-dl30-feed-results.sql','install-dl30-feed-results.sh',
    'dl30-systemd/dota-dl30-valve-index.service','dl30-systemd/dota-dl30-feed-results.service','dl30-systemd/dota-dl30-feed-results.timer']:
    mode==='inputs'?['dl30-feed-inputs.sql','feed-bo3-table.sql','feed-bo3-scores.sql','install-dl30-feed-inputs.sh','dl30-systemd/dota-dl30-feed-inputs.service',
    'dl30-systemd/prepare-on-schedule.conf']:['schedule-feed.sql','schedule-feed-role.sql','install-schedule-feed.sql','install-schedule-feed.sh',
    'dl30-systemd/dota-pandascore-schedule.service','dl30-systemd/dota-pandascore-schedule.timer'];
  for(const path of support){
    const body=await readFile(join(root,'tools/research',path),'utf8');
    files.push([path.split('/').at(-1),Buffer.from(body.replaceAll('\r\n','\n'))]);
  }
}
await mkdir(resolve(target));
const checksums=[];
for (const [name,bytes] of files) {
  await writeFile(join(target,name),bytes,{flag:'wx'});
  const checksum=createHash('sha256').update(bytes).digest('hex')+'  '+name;
  console.log(checksum);
  checksums.push(checksum);
}
if(mode!=='shadow')await writeFile(join(target,'SHA256SUMS'),checksums.join('\n')+'\n',{flag:'wx'});
