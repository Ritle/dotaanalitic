// Run from the repository root. Private local files only, no SSH or installation.
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createDatabase} from '../../../packages/db/dist/index.js';
import {collectStageEvidence} from './stage-evidence-export.mjs';

const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite',{paths:[resolve('apps/web')]})]}));
const root='tools/preparation/vps';
const compare=process.argv.length===3&&process.argv[2]==='--compare-access';
const batch=[];
if(!compare){
 const db=createDatabase(process.env.DATABASE_URL);
 batch.push(...await collectStageEvidence(db,process.argv.slice(2)).finally(()=>db.destroy()));
}
const entry=compare?"import './tools/preparation/vps/stage-access-trial.mjs';":
 "import {runTrial} from './tools/preparation/vps/stage-evidence-trial.mjs';await runTrial(...process.argv.slice(2));";
const worker=await build({stdin:{contents:entry,resolveDir:process.cwd()},bundle:true,format:'esm',platform:'node',
 target:'node22',write:false,external:['pg-native'],
 banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"}});
const guard=String.raw`\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database() !~ '^prep_trial_[a-f0-9]{16}$' THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
`;
await mkdir('.tools',{recursive:true});
const dir=await mkdtemp('.tools/stage-evidence-');
const files={[compare?'compare.mjs':'trial.mjs']:worker.outputFiles[0].contents,
 'stage-accounts.sql':guard+await readFile(root+'/stage-accounts.sql','utf8')};
if(!compare){
 const body=Buffer.from(JSON.stringify(batch)).toString('base64');
 files['import.sql']='\\set bundle '+body+'\n'+await readFile(root+'/stage-evidence-trial.sql','utf8');
}
const sums=[];
for(const [file,data] of Object.entries(files)){
 await writeFile(dir+'/'+file,data,{flag:'wx',mode:0o600});
 sums.push(createHash('sha256').update(data).digest('hex')+'  '+file);
}
await writeFile(dir+'/SHA256SUMS',sums.join('\n')+'\n',{flag:'wx',mode:0o600});
console.log(JSON.stringify({dir,count:batch.length,sums}));
