// Run locally on the test host through peer authentication. No SSH, timers,
// credential files or DB creation. The operator supplies two disposable restores.
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {sql,createDatabase} from '../../../packages/db/dist/index.js';
import {rehearseStageSync} from './stage-sync-trial.mjs';

const address=name=>'postgresql://postgres@localhost/'+name+'?host=/var/run/postgresql';
const loader='dota_operations_loader';
async function session(name,role,action){
 const db=createDatabase(address(name));
 try{
  return await db.connection().execute(async con=>{
   await sql`SET SESSION AUTHORIZATION ${sql.id(role)}`.execute(con);
   return action(con);
  });
 }finally{await db.destroy()}
}

export async function runStageSyncTrial(left,right,input){
 if(left===right||![left,right].every(n=>typeof n==='string'&&/^prep_trial_[a-f0-9]{16}$/.test(n)))
  throw Error('wrong_trial');
 const from=new pg.Client({connectionString:address(left)}),to=new pg.Client({connectionString:address(right)});
 try{
  await from.connect();
  await to.connect();
  await from.query('SET SESSION AUTHORIZATION dota_operations_loader');
  await to.query('SET SESSION AUTHORIZATION dota_operations_sync');
  return await session(left,loader,source=>session(right,loader,destination=>
    session(right,'dota_registry_pc1',sender=>session(right,'dota_registry_pc2',reader=>
     session(right,'dota-preparation',worker=>
      rehearseStageSync({source,destination,sender,reader,worker,from,to},input))))));
 }finally{await Promise.allSettled([from.end(),to.end()])}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 try{
  const [left,right,file]=process.argv.slice(2);
  const input=JSON.parse(await readFile(file,'utf8'));
  console.log(JSON.stringify(await runStageSyncTrial(left,right,input)));
 }catch{
  console.error('Проверка синхронизации не прошла. Проверьте копии, права и свежесть заявки.');
  process.exitCode=1;
 }
}
