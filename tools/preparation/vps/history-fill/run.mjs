import {createDatabase} from '../../../../packages/db/dist/index.js';
import {OpenDotaClient,PostgresProviderBudget} from '../../../../packages/ingestion/dist/index.js';
import {activeFives,fill} from './cycle.mjs';
import assert from 'node:assert/strict';

const [target='dota_descriptive_history',source='dota_operations_stage']=process.argv.slice(2);
if(process.argv.length!==2&&(process.argv.length!==4||!/^codex_descriptive_[a-f0-9]{16}$/.test(target)||
   !/^prep_trial_[a-f0-9]{16}$/.test(source)))throw Error('wrong_database');
const open=name=>createDatabase('postgresql://dota-history-fill@localhost/'+name+'?host=/var/run/postgresql');
const archive=open(target),ops=open(source);
try{
  const intake=process.env.HISTORY_INTAKE_ENABLED??'0';
  assert(['0','1'].includes(intake),'invalid_intake_option');
  const budget=new PostgresProviderBudget(archive,{rpm:30,daily:96,monthly:2000});
  const client=new OpenDotaClient({requestsPerMinute:30,attempts:1,maxRequests:6,timeoutMs:12000},{budget});
  const report=await fill(archive,await activeFives(ops),client,{collectUnreleased:intake==='1'});
  console.log(JSON.stringify(report));
}catch(e){
  const localCodes=['invalid_intake_option','unsafe_intake_permissions'];
  const code=/^[A-Z0-9]{5}$|^(source_[a-z_]+|request_budget_exhausted)$/.test(e.code??'')?e.code:
    localCodes.includes(e.message)?e.message:'invalid_data_or_connection';
  console.error('history_fill_failed',code);process.exitCode=1;
}finally{await ops.destroy();await archive.destroy();}
