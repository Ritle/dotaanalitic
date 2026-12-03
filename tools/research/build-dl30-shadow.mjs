import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const [target,...extra]=process.argv.slice(2);
assert(target && !extra.length,'Usage: build-dl30-shadow.mjs NEW_DIRECTORY');
const root=fileURLToPath(new URL('../../',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const {build}=createRequire(web.resolve('vite/package.json'))('esbuild');
const library='dl30-shadow-cycle.mjs',launcher='run-dl30-shadow-cycle.mjs';
const result=await build({absWorkingDir:root,entryPoints:['tools/research/'+library],platform:'node',
  target:'node22',format:'esm',bundle:true,external:['pg'],write:false});
assert.equal(result.outputFiles.length,1);
const files=[[library,result.outputFiles[0].contents],[launcher,await readFile(join(root,'tools/research',launcher))]];
await mkdir(resolve(target));
for (const [name,bytes] of files) {
  await writeFile(join(target,name),bytes,{flag:'wx'});
  console.log(createHash('sha256').update(bytes).digest('hex')+'  '+name);
}
