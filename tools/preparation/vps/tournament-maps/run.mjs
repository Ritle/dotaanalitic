import {createDatabase} from '../../../../packages/db/dist/index.js';
import {OpenDotaClient,PostgresProviderBudget} from '../../../../packages/ingestion/dist/index.js';
import {collect} from './cycle.mjs';

const [name='dota_operations_stage']=process.argv.slice(2);
if(process.argv.length!==2&&(process.argv.length!==3||!/^prep_trial_[a-f0-9]{16}$/.test(name)))throw Error('wrong_database');
const open=n=>createDatabase('postgresql://dota-history-fill@localhost/'+n+'?host=/var/run/postgresql');
const ops=open(name),quota=open('dota_descriptive_history');
try{
 const budget=new PostgresProviderBudget(quota,{rpm:30,daily:72,monthly:1600});
 const client=new OpenDotaClient({requestsPerMinute:30,attempts:1,maxRequests:2,timeoutMs:16000},{budget});
 const report=await collect(ops,client);
 console.log(JSON.stringify(report));
 if(report.status==='deferred')process.exitCode=1;
}catch(e){
 const code=/^[A-Z0-9]{5}$|^(source_[a-z_]+|request_budget_exhausted)$/.test(e.code??'')?e.code:'invalid_data_or_connection';
 console.error('tournament_maps_failed',code);process.exitCode=1;
}finally{await ops.destroy();await quota.destroy();}
