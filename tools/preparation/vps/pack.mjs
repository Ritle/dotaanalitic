import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite',{paths:[resolve('apps/web')]})]}));
const root='tools/preparation/vps',out='.tools/preparation-release';
await mkdir(out,{recursive:true});
await build({entryPoints:[root+'/run.mjs'],bundle:true,format:'esm',platform:'node',target:'node22',
  outfile:out+'/worker.mjs',external:['pg-native'],banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"}});
const files=['operator.sql','install.sql','install-history.sql','install-scope.sql','install-stage-check.sql','install-account-five-worker.sql','install-account-roles.sql','account-role-archive.sql','archive-reader.sql','role-receipts.sql','stage-accounts.sql','dota-preparation.service','dota-preparation.timer','dota-preparation-roles.conf','deploy-account-roles.sh'];
for(const name of files)await copyFile(root+'/'+name,out+'/'+name);
const migrations=['109_preparation_worker.sql','110_preparation_history.sql','111_preparation_scope.sql','115_preparation_stage_check.sql','117_account_five_worker.sql','118_account_role_jobs.sql'];
for(const migration of migrations)await copyFile('packages/db/migrations/'+migration,out+'/'+migration);
const sums=[];
for(const name of ['worker.mjs',...migrations,...files])sums.push(createHash('sha256').update(await readFile(out+'/'+name)).digest('hex')+'  '+name);
await writeFile(out+'/SHA256SUMS',sums.join('\n')+'\n');
console.log(sums.slice(0,4));
