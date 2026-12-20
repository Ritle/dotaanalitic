// Run on either operator workstation with its existing private .env loaded.
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {dirname,resolve,join} from 'node:path';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {verifySnapshot} from './store.mjs';
const [envPath='.env',...extra]=process.argv.slice(2);assert(!extra.length);
const path=resolve(envPath),url=new URL(process.env.RESEARCH_DATABASE_URL);
url.pathname='/dota_descriptive_history';
const db=createDatabase(url.href);
try{
 const access=(await sql`SELECT current_user name,
  NOT has_schema_privilege('public','CREATE') AND NOT has_database_privilege(current_database(),'TEMP')
  AND NOT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='public' AND has_table_privilege(quote_ident(schemaname)||'.'||quote_ident(tablename),'INSERT,UPDATE,DELETE,TRUNCATE')) readonly`.execute(db)).rows[0];
 assert(['dota_registry_pc1','dota_registry_pc2'].includes(access.name)&&access.readonly,'unexpected_reader_permissions');
 const row=(await sql`SELECT sha256,snapshot_text FROM descriptive_archive_batches ORDER BY imported_at DESC LIMIT 1`.execute(db)).rows[0];
 assert(row,'missing_verified_archive');
 const result=await verifySnapshot(db,JSON.parse(row.snapshot_text));assert.equal(result.sha256,row.sha256);
 const old=await readFile(path,'utf8'),line='DESCRIPTIVE_HISTORY_DATABASE_URL='+url.href;
 const matches=old.match(/^DESCRIPTIVE_HISTORY_DATABASE_URL=.*$/gm)??[];assert(matches.length<=1,'duplicate_env_setting');
 if(matches[0]===line){console.log(JSON.stringify({...result,configuration:'unchanged',reader:access.name}));}
 else{
  const backupDir=join(dirname(path),'.tools','private-descriptive-source');await mkdir(backupDir,{recursive:true});
  await writeFile(join(backupDir,Date.now()+'.json'),JSON.stringify({previous:matches[0]??null}),{flag:'wx',mode:0o600});
  const updated=matches.length?old.replace(/^DESCRIPTIVE_HISTORY_DATABASE_URL=.*$/m,()=>line):old.trimEnd()+'\n'+line+'\n';
  assert.equal(await readFile(path,'utf8'),old,'environment_changed_concurrently');
  await writeFile(path,updated,{mode:0o600});
  console.log(JSON.stringify({...result,configuration:'updated',reader:access.name}));
 }
}finally{await db.destroy();}
