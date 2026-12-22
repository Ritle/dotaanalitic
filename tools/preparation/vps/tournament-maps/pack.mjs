import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite',{paths:[resolve('apps/web')]})]}));
const root='tools/preparation/vps/tournament-maps',out='.tools/tournament-maps-release';
await mkdir(out,{recursive:true});
await build({entryPoints:[root+'/run.mjs'],bundle:true,format:'esm',platform:'node',target:'node22',
 outfile:out+'/collect.mjs',external:['pg-native'],banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"},
 plugins:[{name:'bundle-valve-zod',setup(builder){
  builder.onLoad({filter:/valve-review\.mjs$/},async({path})=>{
   const text=await readFile(path,'utf8');
   const loader="const {z}=createRequire(new URL('../../../../packages/ingestion/package.json',import.meta.url))('zod');";
   if(!text.includes(loader))throw Error('valve_loader_changed');
   const zod=require.resolve('zod',{paths:[resolve('packages/ingestion')]});
   return {contents:text.replace(loader,'import {z} from '+JSON.stringify(zod)+';'),loader:'js',resolveDir:resolve(root)};
  });
 }}]});
const files=['install.sql','season.sql','pairs.sql','valve.sql','valve-rollback.sql',
 'recent-leagues.sql','recent-leagues-rollback.sql','dota-tournament-maps.service','dota-tournament-maps.timer'];
for(const name of files)await copyFile(root+'/'+name,out+'/'+name);
const sums=[];
for(const name of ['collect.mjs',...files])sums.push(createHash('sha256').update(await readFile(out+'/'+name)).digest('hex')+'  '+name);
await writeFile(out+'/SHA256SUMS',sums.join('\n')+'\n');
console.log(sums[0]);
