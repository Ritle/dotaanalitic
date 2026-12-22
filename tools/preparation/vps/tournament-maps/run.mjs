import {createDatabase} from '../../../../packages/db/dist/index.js';
import {OpenDotaClient,PostgresProviderBudget,ArchiveEvidenceClient} from '../../../../packages/ingestion/dist/index.js';
import {collect} from './cycle.mjs';
import {collectValveSources} from './recent-league.mjs';

const [name='dota_operations_stage',mode]=process.argv.slice(2);
if(process.argv.length!==2&&(!/^prep_trial_[a-f0-9]{16}$/.test(name)||
 !(process.argv.length===3||process.argv.length===4&&mode==='--valve-only')))throw Error('wrong_database');
const open=n=>createDatabase('postgresql://dota-history-fill@localhost/'+n+'?host=/var/run/postgresql');
const ops=open(name);
async function openDota(){
 const quota=open('dota_descriptive_history');
 try{
  const budget=new PostgresProviderBudget(quota,{rpm:30,daily:72,monthly:1600});
  const client=new OpenDotaClient({requestsPerMinute:30,attempts:1,maxRequests:2,timeoutMs:16000},{budget});
  const report=await collect(ops,client);
  console.log(JSON.stringify(report));
  if(report.status==='deferred')process.exitCode=1;
 }catch(e){
  const code=/^[A-Z0-9]{5}$|^(source_[a-z_]+|request_budget_exhausted)$/.test(e.code??'')?e.code:'invalid_data_or_connection';
  console.error('tournament_maps_failed',code);process.exitCode=1;
 }finally{await quota.destroy();}
}
try{
 if(!mode)await openDota();
 const report=await collectValveSources(ops,new ArchiveEvidenceClient({maxRequests:6}));
 console.log(JSON.stringify(report));
 if(report.valve.status==='deferred'||report.recent?.status==='deferred')process.exitCode=1;
}catch(e){
 console.error('valve_maps_failed',/^[A-Z0-9]{5}$/.test(e.code??'')?e.code:'invalid_data_or_connection');
 process.exitCode=1;
}finally{await ops.destroy();}
