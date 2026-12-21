import {openSync,closeSync,writeFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

// Launched by the GUI script host. Keep only the latest cycle's bounded logs
// beside the private config; no shell, environment dump or credential arguments.
const [dotenv,settings]=process.argv.slice(2);
if(process.argv.length!==4)process.exit(2);
const directory=dirname(resolve(settings));
let out,err;
try{
  out=openSync(resolve(directory,'peer-last.stdout.log'),'w',0o600);
  err=openSync(resolve(directory,'peer-last.stderr.log'),'w',0o600);
  const child=spawnSync(process.execPath,['--env-file='+resolve(dotenv),
    fileURLToPath(new URL('./run.mjs',import.meta.url)),'sync',resolve(settings)],
    {windowsHide:true,stdio:['ignore',out,err],timeout:240000});
  const exitCode=child.status??1;
  writeFileSync(resolve(directory,'peer-last-status.json'),JSON.stringify({
    at:new Date().toISOString(),exitCode,error:child.error?.code??null
  })+'\n',{mode:0o600});
  process.exitCode=exitCode;
}catch{process.exitCode=1;}
finally{if(out!==undefined)closeSync(out);if(err!==undefined)closeSync(err);}
