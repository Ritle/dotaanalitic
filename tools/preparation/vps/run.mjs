import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import {createDatabase,PandaScoreQuotaRepository} from '../../../packages/db/dist/index.js';
import {PandaScoreClient} from '../../../packages/ingestion/dist/pandascore/client.js';
import {DurablePandaScoreBudget} from '../../../packages/ingestion/dist/pandascore/budget.js';
import {cycle} from './cycle.mjs';
import {refreshHistory} from './history.mjs';
import {discover} from './discovery.mjs';
import {refreshAccountRoles,sharedRoleSource} from './account-roles.mjs';

const production='dota_operations_stage';
const target=process.argv[2]??production;
if(process.argv.length>3||target!==production&&!/^prep_trial_[a-f0-9]{16}$/.test(target))throw Error('invalid_database');
const open=name=>createDatabase('postgresql://dota-preparation@localhost/'+name+'?host=/var/run/postgresql');
const db=open(target),quota=target===production?db:open(production);
const archive=open('dota_descriptive_history');
try{
  try{
    const history=await refreshHistory(db,archive);
    if(history.status!=='idle')console.log(JSON.stringify({history}));
  }catch(e){
    console.error('preparation_history_failed',/^[A-Z0-9]{5}$/.test(e.code??'')?e.code:'invalid_data_or_connection');
    process.exitCode=1;
  }
  const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(quota,''));
  const request=async (maxRequests,read)=>{
    const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
    const snapshot=await read(new PandaScoreClient({apiToken:token,maxRequests,timeoutMs:10000,
      maxWaitMs:maxRequests===1?0:10000},{budget}));
    if(JSON.stringify(snapshot).includes(token))throw Error('credential_echo');
    return snapshot;
  };
  const result=await cycle(db,stage=>request(2,client=>client.getPreparationRosters(stage)));
  console.log(JSON.stringify(result));
  if(['completed','idle','awaiting_rosters'].includes(result.status)){
   try{
    // Optional credential: absence must not break roster/schedule collection.
    let token;
    try{token=parseEnv(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'stratz.env'),'utf8')).STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');}
    catch(e){if(e.code!=='ENOENT')throw Error('role_credential_unavailable');}
    const roles=await refreshAccountRoles(db,archive,token?sharedRoleSource(quota,token):null);
    if(roles.status!=='idle')console.log(JSON.stringify({accountRoles:roles}));
   }catch(e){
    console.error('preparation_account_roles_failed',/^[A-Z0-9]{5}$/.test(e.code??'')?e.code:'invalid_data_or_connection');process.exitCode=1;
   }
  }
  const canDiscover=['completed','idle','awaiting_rosters'].includes(result.status);
  if(!canDiscover&&result.status!=='busy')process.exitCode=1;
  if(canDiscover||result.status==='failed'&&
     ['invalid_roster','source_schema_invalid','source_id_mismatch'].includes(result.reason)){
    const discovery=await discover(db,page=>request(1,client=>client.getUpcomingMatches(page)));
    if(discovery.status!=='idle')console.log(JSON.stringify({discovery}));
    if(discovery.status==='failed'||discovery.status==='lease_expired')process.exitCode=1;
  }
}catch(e){
  const code=/^[A-Z0-9]{5}$/.test(e.code??'')?e.code:'invalid_data_or_connection';
  console.error('preparation_cycle_failed',code);
  process.exitCode=1;
}finally{
  await archive.destroy();
  await db.destroy();
  if(quota!==db)await quota.destroy();
}
