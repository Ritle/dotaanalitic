import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite',{paths:[resolve('apps/web')]})]}));
const root='tools/preparation/vps/history-fill',out='.tools/history-fill-release';
await mkdir(out,{recursive:true});
await build({entryPoints:[root+'/run.mjs'],bundle:true,format:'esm',platform:'node',target:'node22',
  outfile:out+'/fill.mjs',external:['pg-native'],banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"},
  plugins:[{name:'worker-zod',setup(build){
    // The existing archive scripts load Zod relative to the monorepo. Bundle that exact dependency.
    build.onLoad({filter:/(feed|store)\.mjs$/},async({path})=>{
      if(!['feed','store'].some(n=>path===resolve('tools/research/descriptive-vps/'+n+'.mjs')))return;
      const text=await readFile(path,'utf8');
      const loader="const {z}=createRequire(new URL('../../../apps/worker/package.json',import.meta.url))('zod');";
      if(!text.includes(loader))throw Error('archive_loader_changed');
      const zod=require.resolve('zod',{paths:[resolve('apps/worker')]});
      return {contents:text.replace(loader,'import {z} from '+JSON.stringify(zod)+';'),loader:'js',resolveDir:resolve('tools/research/descriptive-vps')};
    });
  }}]});
const files=['schema.sql','install.sql','install-archive.sql','intake-schema.sql','install-intake.sql','dota-history-fill.service','dota-history-fill.timer'];
for(const name of files)await copyFile(root+'/'+name,out+'/'+name);
const migration='112_preparation_gap_requests.sql';
await copyFile('packages/db/migrations/'+migration,out+'/'+migration);
files.push(migration);
const sums=[];
for(const name of ['fill.mjs',...files])sums.push(createHash('sha256').update(await readFile(out+'/'+name)).digest('hex')+'  '+name);
await writeFile(out+'/SHA256SUMS',sums.join('\n')+'\n');
console.log(sums[0]);
