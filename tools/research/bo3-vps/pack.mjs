import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite',{paths:[resolve('apps/web')]})]}));
const root='tools/research/bo3-vps',out='.tools/bo3-vps-qa/release';
await mkdir(out,{recursive:true});
await build({entryPoints:{monitor:root+'/run.mjs',feed:root+'/feed.mjs'},bundle:true,format:'esm',platform:'node',target:'node22',
  outdir:out, outExtension:{'.js':'.mjs'},external:['pg-native'],banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"}});
const files=['schema.sql','role.sql','watch.sql','install.sh','check.sh','dota-bo3-watch.service',
  'dota-bo3-watch.timer','dota-bo3-alert.service','dota-bo3-alert.timer','dota-bo3-rosters.service','dota-bo3-rosters.timer'];
for(const name of files)await copyFile(root+'/'+name,out+'/'+name);
const sums=[];
for(const name of ['monitor.mjs','feed.mjs',...files])sums.push(createHash('sha256').update(await readFile(out+'/'+name)).digest('hex')+'  '+name);
await writeFile(out+'/SHA256SUMS',sums.join('\n')+'\n');
console.log(sums[0]);
