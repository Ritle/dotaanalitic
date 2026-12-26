import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {admit} from './admit.mjs';

// Metadata artifacts must already be in the private registry. This command never
// downloads map results, selects a policy, installs tables or changes reservations.
let db;
try{
 const [action,metadataSha256,previewPath,...extra]=process.argv.slice(2);
 assert(!extra.length&&['preview','publish'].includes(action),'invalid_arguments');
 assert(/^[a-f0-9]{64}$/.test(metadataSha256??''),'invalid_metadata_key');
 assert(action==='publish'?Boolean(previewPath):!previewPath,'invalid_preview_argument');
 let expected=null;
 if(previewPath){
  const bytes=await readFile(previewPath);assert(bytes.length<=65536,'preview_too_large');
  const preview=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  assert(preview.metadataSha256===metadataSha256&&preview.status==='ready'&&preview.published===false,'preview_mismatch');
  expected=preview.context;
 }
 assert(process.env.RESEARCH_DATABASE_URL,'registry_connection_required');
 db=new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:10000});
 await db.connect();
 const result=await admit(db,{metadataSha256,commit:action==='publish',expected});
 process.stdout.write(JSON.stringify({metadataSha256,...result})+'\n');
 if(['blocked','held','retry'].includes(result.status))process.exitCode=2;
}catch{
 // Provider/PG errors can contain private payloads or connection details.
 process.stderr.write('Не удалось проверить допуск истории: проверьте параметры, артефакты и доступ к реестру.\n');
 process.exitCode=1;
}finally{await db?.end();}
