import {readFile,writeFile,rename} from 'node:fs/promises';
import {createDatabase} from '../../../packages/db/dist/index.js';
import {feedCycle} from './feed.mjs';
if(!process.env.DESCRIPTIVE_TARGET_URL||!process.env.DESCRIPTIVE_REGISTRY_URL)throw Error('explicit_database_urls_required');
const db=createDatabase(process.env.DESCRIPTIVE_TARGET_URL),registry=createDatabase(process.env.DESCRIPTIVE_REGISTRY_URL);
try{
 const catalogue=JSON.parse(await readFile(new URL('./catalogue.json',import.meta.url),'utf8'));
 const result=await feedCycle(db,registry,catalogue);
 if(process.argv[2]){await writeFile(process.argv[2]+'.next',JSON.stringify(result)+'\n',{mode:0o600});await rename(process.argv[2]+'.next',process.argv[2]);}
 console.log(JSON.stringify(result));
}catch(error){
 console.error(JSON.stringify({format:'descriptive-feed-error-v1',status:'failed',code:/^[A-Z0-9_]{2,24}$/.test(error.code??'')?error.code:'FEED_VALIDATION_OR_CONNECTION_FAILED'}));process.exitCode=1;
}finally{await db.destroy();await registry.destroy();}
