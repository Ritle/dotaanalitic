import {open} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {Steam32Schema} from '../packages/contracts/dist/index.js';
import {createProviderRuntime,RoleProfileClient} from '../packages/ingestion/dist/index.js';
import {RoleProfileRepository} from '../packages/db/dist/index.js';
const [id,file,...rest]=process.argv.slice(2);
const withStratz=rest.length===1&&rest[0]==='--stratz-alias';
if(!Steam32Schema.safeParse(id).success||!file||(rest.length&&!withStratz)){console.error('Использование: capture-player-profile.mjs account-id new-capture.json [--stratz-alias]');process.exit(2);}
let output,runtime;
try{
 output=await open(file,'wx');runtime=createProviderRuntime(process.env,3);
 const result=await runtime.client.getPlayer(id);
 let stratzProfile;
 if(withStratz){
  const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
  if(!token)throw new Error('stratz_not_configured');
  const quota=new RoleProfileRepository(runtime.db);
  const client=new RoleProfileClient('stratz',token,{
   async beforeRequest(){
    for(let attempt=0;attempt<3;attempt++){
     const wait=await quota.claimStratz();
     if(!wait)return;
     if(wait>1500||attempt===2)throw new Error('stratz_rate_limited');
     await delay(wait+1);
    }
   },
   async observe(status,retry,headers){
    await quota.blockStratz(Math.max(status===429?Math.max(60000,retry??0):retry??0,
     headers.get('x-ratelimit-remaining-minute')==='0'?60000:0,
     headers.get('x-ratelimit-remaining-day')==='0'?86400000-Date.now()%86400000:0));
   },
  });
  stratzProfile=await client.read(id);
 }
 await output.writeFile(JSON.stringify({schemaVersion:1,mode:'current_profile_capture',accountId:id,
  observation:{rawBody:result.rawBody,source:result.source},stratzProfile,requests:runtime.client.requestStats},null,2)+'\n');
 console.log(JSON.stringify({status:result.data.profile?.account_id===id?'observed':'unavailable',accountId:id,
  payloadSha256:result.source.payloadSha256,requests:runtime.client.requestStats,identityWrites:0}));
}catch(error){console.error(JSON.stringify({code:error?.code==='EEXIST'?'output_exists':'profile_capture_failed',
 message:'Профиль не сохранён. Проверьте источник, лимит запросов и путь нового файла.'}));process.exitCode=1;
}finally{await output?.close();await runtime?.close();}
