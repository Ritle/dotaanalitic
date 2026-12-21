import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase,PandaScoreQuotaRepository} from '../../../packages/db/dist/index.js';
import {PandaScoreClient} from '../../../packages/ingestion/dist/pandascore/client.js';
import {DurablePandaScoreBudget} from '../../../packages/ingestion/dist/pandascore/budget.js';
import {cycle} from './cycle.mjs';
import {refreshHistory} from './history.mjs';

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
  const result=await cycle(db,async stage=>{
    const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
    const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(quota,''));
    const snapshot=await new PandaScoreClient({apiToken:token,maxRequests:2,timeoutMs:10000},{budget}).getPreparationRosters(stage);
    if(JSON.stringify(snapshot).includes(token))throw Error('credential_echo');
    return snapshot;
  });
  console.log(JSON.stringify(result));
  if(!['completed','idle','busy'].includes(result.status))process.exitCode=1;
}catch(e){
  const code=/^[A-Z0-9]{5}$/.test(e.code??'')?e.code:'invalid_data_or_connection';
  console.error('preparation_cycle_failed',code);
  process.exitCode=1;
}finally{
  await archive.destroy();
  await db.destroy();
  if(quota!==db)await quota.destroy();
}
