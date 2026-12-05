import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,mkdir,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

// The collector atomically replaces latest.json. Pin the exact bytes for each import.
const run=promisify(execFile),[file,mode,...extra]=process.argv.slice(2);
if(!file||extra.length||(mode!==undefined && mode!=='--once'))throw Error('usage: watch-dl30-map-import.mjs PATH_TO_LATEST_INDEX [--once]');
const directory=resolve('.tools/dl30-map-import-runs');
await mkdir(directory,{recursive:true});
let completed=null;
for(;;){
  try{
    const bytes=await readFile(file),index=JSON.parse(bytes);
    if(!index.graph?.sha256)throw Error('missing_graph');
    if(index.graph.sha256!==completed){
      const batch=await mkdtemp(join(directory,'run-')),input=join(batch,'index.json'),report=join(batch,'report.json');
      await writeFile(input,bytes,{flag:'wx'});
      try{
        await run(process.execPath,['--env-file-if-exists=.env','tools/research/import-dl30-isolated-history.mjs',input,report]);
        const {rows,verifiedProtocols}=JSON.parse(await readFile(report,'utf8'));
        const pending=rows.length-verifiedProtocols;
        if(!pending)completed=index.graph.sha256;
        console.log(JSON.stringify({report,pending}));
        if(pending && mode==='--once')process.exitCode=1;
        if(pending && !mode)await wait(300000);
      }finally{await unlink(input);}
    }
  }catch(error){
    console.error(JSON.stringify({event:'dl30_map_import_unavailable',code:error.code??'import_failure'}));
    if(mode==='--once')process.exitCode=1;
  }
  if(mode==='--once')break;
  await wait(60000);
}
