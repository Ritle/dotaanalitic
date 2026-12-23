import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {createDatabase,sql,IdentityRepository,readAccountEvidence,resolveIdentity,
 appendAccountEvidenceInTransaction,observeLocalAccountEvidence} from '../../../packages/db/dist/index.js';
import {collectCatalogueEvidence,syncCatalogueEvidence} from '../../../apps/api/dist/modules/lineup-sync/evidence.js';
import {collectPlayerAliases,syncPlayerAliases} from '../../../apps/api/dist/modules/lineup-sync/aliases.js';
import {rehearseStageSync} from './stage-sync-trial.mjs';
import {collectStageEvidence} from './stage-evidence-export.mjs';
import {GeneralLineups} from '../../../apps/api/dist/modules/lineup-sync/general.js';

import {copyFile,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// Standalone synthetic rehearsal. Never use an existing server, credentials or application URL.
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
assert(process.argv.length===3,'Pass the PostgreSQL 16 bin directory');
const bin=await realpath(process.argv[2]);
const exe=name=>join(bin,name+(process.platform==='win32'?'.exe':''));
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^PG|DATABASE_URL/i.test(name)));
const options={windowsHide:true,stdio:'pipe',env,cwd:root};
assert.match(execFileSync(exe('initdb'),['--version'],options).toString(),/PostgreSQL\) 16\./);
const tools=join(root,'.tools');
await mkdir(tools,{recursive:true});
const work=await mkdtemp(join(tools,'stage-check-test-'));
const data=join(work,'data'),passwordFile=join(work,'password');
const port=String(49000+randomBytes(2).readUInt16BE()%15000);
const url=new URL('postgresql://postgres@127.0.0.1:'+port+'/postgres');
url.password=randomBytes(24).toString('hex');
const migration='115_preparation_stage_check.sql';
const pack=join(root,'.tools/preparation-release');
const digest=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
async function bootstrap(){
 // Use the project migrator on a private copy of the pre-upgrade SQL files.
 const folder=join(work,'packages/db/migrations');
 await mkdir(folder,{recursive:true});
 await mkdir(join(work,'scripts/lib'),{recursive:true});
 for(const name of ['scripts/migrate.mjs','scripts/lib/historical-migration-checksum.mjs'])
  await copyFile(join(root,name),join(work,name));
 const source=join(root,'packages/db/migrations');
 for(const name of await readdir(source)){
  if(/^\d{3}_.*\.sql$/.test(name)&&name<migration)await copyFile(join(source,name),join(folder,name));
 }
 execFileSync(process.execPath,[join(work,'scripts/migrate.mjs')],{...options,env:{...env,DATABASE_URL:uri('dota_operations_stage')}});
}
function psql(db,file,args=[]){
 execFileSync(exe('psql'),['-X','-v','ON_ERROR_STOP=1',...args,'-f',file],{...options,
  env:{...env,PGHOST:url.hostname,PGPORT:port,PGUSER:url.username,PGPASSWORD:url.password,PGDATABASE:db}});
}
async function upgrade(target){
 const hash=await digest(join(pack,migration));
 assert.equal(hash,await digest(join(root,'packages/db/migrations',migration)));
 const installer='install-stage-check.sql';
 assert.equal(await digest(join(pack,installer)),await digest(join(root,'tools/preparation/vps',installer)));
 const apply=()=>psql(target,join(pack,installer),['-v','checksum='+hash]);
 apply();
 assert.throws(apply,/schema_changed/);
}
let started=false;
const uri=n=>{const x=new URL(url);x.pathname='/'+n;return x.href};
const dbs=[],sessions=[];
function open(n){
 const db=createDatabase(uri(n));dbs.push(db);
 return db;
}
async function raw(n,role){
 const client=new pg.Client({connectionString:uri(n)});await client.connect();sessions.push(client);
 if(role)await client.query('SET SESSION AUTHORIZATION "'+role+'"');return client;
}
const id=()=> 'prep_trial_'+randomBytes(8).toString('hex');
const left=id(),right=id();
try{
 await writeFile(passwordFile,url.password,{mode:0o600});
 execFileSync(exe('initdb'),['-D',data,'-U','postgres','--no-locale','-E','UTF8','-A','scram-sha-256','--pwfile='+passwordFile],options);
 await rm(passwordFile);
 // Keep the new cluster loopback-only even on systems with a shared socket directory.
 await writeFile(join(data,'postgresql.auto.conf'),"listen_addresses='127.0.0.1'\nport="+port+"\nunix_socket_directories=''\n");
 // On Windows the postmaster can inherit a pipe and keep execFileSync waiting.
 execFileSync(exe('pg_ctl'),['-D',data,'-l',join(work,'pg.log'),'-w','start'],{...options,stdio:'ignore'});
 started=true;
 const admin=await raw('postgres');
 assert.equal(await realpath((await admin.query("SELECT current_setting('data_directory') AS path")).rows[0].path),await realpath(data));
 const loader='dota_operations_loader';
 await admin.query('CREATE ROLE dota_operations_loader; CREATE ROLE dota_registry_pc1; CREATE ROLE dota_registry_pc2; CREATE ROLE "dota-preparation"; CREATE ROLE dota_operations_sync');
 await admin.query('CREATE DATABASE dota_operations_stage OWNER dota_operations_loader');
 await bootstrap();
 const template=await raw('dota_operations_stage');
 await template.query(`ALTER TABLE schema_migrations OWNER TO dota_operations_loader;
 ALTER TABLE preparation_authority.worker_results OWNER TO dota_operations_loader;
 CREATE SCHEMA operations_sync AUTHORIZATION dota_operations_loader;
 GRANT ALL ON ALL TABLES IN SCHEMA public,preparation_authority TO dota_operations_loader;
 GRANT ALL ON ALL SEQUENCES IN SCHEMA public,preparation_authority TO dota_operations_loader;
 GRANT USAGE ON SCHEMA public,preparation_authority TO dota_operations_loader,dota_registry_pc1,dota_registry_pc2,"dota-preparation";
 GRANT USAGE ON SCHEMA operations_sync TO dota_registry_pc1;
 GRANT SELECT ON preparation_authority.current_general_lineups,preparation_authority.stage_scope,preparation_authority.worker_results TO dota_registry_pc1,dota_registry_pc2,"dota-preparation";
 GRANT SELECT(id,login,is_active,account_role,created_at,updated_at) ON app_users TO dota_operations_sync;
 GRANT SELECT,INSERT ON teams,players,provider_team_catalogue,expected_roster_catalogue_bindings,provider_player_links,owner_lineup_templates TO dota_operations_sync;
 GRANT SELECT ON provider_team_catalogue,provider_player_links,expected_roster_catalogue_bindings,owner_lineup_templates,player_account_evidence,player_external_accounts,account_evidence_local_receipts TO "dota-preparation";
 GRANT SELECT(id,is_active,account_role) ON app_users TO "dota-preparation";
 GRANT SELECT,INSERT,UPDATE ON preparation_authority.worker_stages,preparation_authority.worker_results TO "dota-preparation";
 GRANT SELECT,INSERT,UPDATE,DELETE ON preparation_authority.history_demand TO "dota-preparation";
 GRANT SELECT,INSERT ON preparation_authority.worker_rosters,preparation_authority.requests,preparation_authority.validation_receipts,preparation_authority.decisions TO "dota-preparation";
 GRANT SELECT,INSERT,UPDATE(revision) ON preparation_authority.heads TO "dota-preparation";
 GRANT EXECUTE ON FUNCTION preparation_authority.lock_active_owner(uuid) TO "dota-preparation";
 GRANT USAGE ON ALL SEQUENCES IN SCHEMA preparation_authority TO "dota-preparation";`);
 psql('dota_operations_stage','tools/preparation/install-evidence-sync.sql');
 for(let i=0;i<2;i++)psql('dota_operations_stage','tools/preparation/install-alias-sync.sql');
 const owner=randomUUID(),manual=Array.from({length:5},(_,i)=>({providerPlayerId:String(801+i),accountId:String(101+i),role:i+1}));
 await template.query("INSERT INTO app_users(id,login,password_hash) VALUES($1,'synthetic-owner',repeat('x',40))",[owner]);
 for(let i=0;i<5;i++){
  await template.query("INSERT INTO players(id,nickname,opendota_account_id) VALUES($1,'Synthetic '||$2::text,$3)",[11+i,i,101+i]);
  if(i>=2)await template.query("INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at) VALUES($1,'opendota',$2,'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')",[11+i,String(101+i)]);
 }
 const now=new Date(Date.now()-1000).toISOString();
 const teams=[{providerTeamId:'701',name:'Synthetic',players:manual.map(p=>({providerPlayerId:p.providerPlayerId,name:'Synthetic '+p.accountId}))}];
 await template.query("INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at,next_at) VALUES(901,1,now()+interval '1 hour',now()-interval '1 minute',now()+interval '30 minutes')");
 // A text sort of the projected ID would incorrectly prefer 998 over 1028.
 for(const [id,stamp] of [[998,new Date(Date.parse(now)-60000).toISOString()],[1028,now]]){
  const text=JSON.stringify({data:teams,source:{provider:'pandascore',adapterVersion:'synthetic-v1',
   endpoint:'/tournaments/901/rosters',fetchedAt:stamp,knownAt:null,payloadSha256:'c'.repeat(64),attempts:1,rateLimitRemaining:null}});
  await template.query(`INSERT INTO preparation_authority.worker_rosters(id,stage,schedule_id,origin,body,digest,fetched_at)
   OVERRIDING SYSTEM VALUE VALUES($1,901,1,'shared',$2,$3,$4)`,[id,text,createHash('sha256').update(text).digest('hex'),stamp]);
 }
 await template.end();sessions.pop();
 for(const n of [left,right])await admin.query('CREATE DATABASE '+n+' TEMPLATE dota_operations_stage OWNER dota_operations_loader');
 await upgrade(right);
 const l=open(left),r=open(right);
 for(const id of [101,102])await new IdentityRepository(l).appendAccountEvidence({playerId:String(id-90),provider:'opendota',externalAccountId:String(id),status:'verified',eventAt:null,knownAt:null,fetchedAt:'2026-01-01T10:00:00.000Z',evidenceRef:'review-sha256:'+'1'.repeat(64)+';payload-sha256:'+'2'.repeat(64)+';account:'+id,source:'reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers'});
 const batch=await collectStageEvidence(l,['101','102']);
 const from=await raw(left,loader),to=await raw(right,'dota_operations_sync');
 const as=(db,role,action)=>db.connection().execute(async con=>{
  await sql`SET SESSION AUTHORIZATION ${sql.id(role)}`.execute(con);
  try{return await action(con)}
  finally{await sql`RESET SESSION AUTHORIZATION`.execute(con)}
 });
 async function checkHidden(db){
  for(const role of ['dota_registry_pc1','dota_registry_pc2']){
   const rows=await as(db,role,con=>new GeneralLineups(fn=>fn(con)).pendingTeams());
   assert.equal(rows.length,1);
   assert.equal(rows[0].tournamentId,'901');
   assert.equal(rows[0].stageCheck,null);
  }
 }
 await checkHidden(l); // Version 114, before the new columns exist.
 const input={stage:'901',team:'701',manual,primary:batch.map(r=>r.digest),otherStage:'902',synthetic:true};
 const result=await as(l,loader,source=>as(r,loader,destination=>
  as(r,'dota_registry_pc1',sender=>as(r,'dota_registry_pc2',reader=>as(r,'dota-preparation',worker=>
   rehearseStageSync({source,destination,sender,reader,worker,from,to},input))))));
 assert.equal(result.receipt,'1028');
 assert.deepEqual(result.checks,['review','ready','ready']);
 await as(r,'dota-preparation',async con=>{
  await sql`UPDATE preparation_authority.worker_results SET stage_check_receipt_id=receipt_id+1`.execute(con);
  await checkHidden(r);
  await sql`UPDATE preparation_authority.worker_results SET stage_check_receipt_id=receipt_id`.execute(con);
  await sql`UPDATE preparation_authority.worker_stages SET next_at=now()-interval '1 minute'`.execute(con);
  await checkHidden(r);
 });
 // PC1 must be able to publish reviewed account evidence even before there
 // is a team decision. The receiver is installed from the actual SQL above.
 for(const db of [l,r])await sql`INSERT INTO players(id,nickname,opendota_account_id)
   VALUES(31,'same',301),(32,'same',302),(33,'same',${db===l?303:999})`.execute(db);
 const catalogue=new IdentityRepository(l);
 const proof=id=>({playerId:String(id-270),provider:'opendota',externalAccountId:String(id),
   status:'verified',knownAt:'2026-01-02T00:00:00.000Z',eventAt:null,fetchedAt:'2026-01-02T00:00:00.000Z',
   evidenceRef:'review-sha256:'+'1'.repeat(64)+';payload-sha256:'+'2'.repeat(64)+';account:'+id,
   source:'reviewed-current-profile-v1:https://api.opendota.com/api/players/'+id});
 for(const id of [301,302,303])await catalogue.appendAccountEvidence(proof(id));
 const rows=await collectCatalogueEvidence(l);
 assert.deepEqual(rows.map(x=>x.account),['301','302','303']);
 const pc1=fn=>as(r,'dota_registry_pc1',fn);
 const deliver=()=>pc1(con=>syncCatalogueEvidence(l,con));
 const receive=(con,batch)=>sql`SELECT operations_sync.receive_catalogue_evidence(${JSON.stringify(batch)}::jsonb)`.execute(con);
 await assert.rejects(as(r,'dota_registry_pc2',con=>receive(con,rows)),{code:'42501'});
 await assert.rejects(pc1(con=>receive(con,[{...rows[0],primary:'302'}])),/invalid catalogue evidence/);
 const body=JSON.stringify({...proof(301),source:proof(302).source});
 await assert.rejects(pc1(con=>receive(con,[{...rows[0],body,digest:createHash('sha256').update(body).digest('hex')}])),/unreviewed/);
 assert.deepEqual(await deliver(),{state:'pending',checked:3,delivered:2,deferred:1});
 assert.equal((await deliver()).delivered,0);
 const check=async id=>resolveIdentity(await readAccountEvidence(r,[id]),id,null).status;
 assert.equal(await check('301'),'verified');
 assert.equal(await check('302'),'verified');
 assert.equal(await check('303'),'unknown');
 assert.equal((await sql`SELECT 1 FROM provider_player_links WHERE player_id IN (31,32,33)`.execute(r)).rows.length,0);
 assert.equal((await readAccountEvidence(r,['301'],'2026-01-03T00:00:00.000Z')).length,0);
 await sql`UPDATE players SET opendota_account_id=303 WHERE id=33`.execute(r);
 assert.deepEqual(await deliver(),{state:'synced',checked:3,delivered:1,deferred:0});
 await catalogue.appendAccountEvidence({...proof(301),status:'rejected'});
 assert.equal((await deliver()).delivered,1);
 assert.equal(await check('301'),'conflict');
 assert.equal((await deliver()).delivered,0);
 // More than one transport batch, including a previous commit whose receipt
 // was lost. All names are identical to exercise numeric matching only.
 for(const db of [l,r])await sql`INSERT INTO players(id,nickname,opendota_account_id)
   SELECT i-270,'same',i FROM generate_series(1001,1489) i`.execute(db);
 await l.transaction().execute(async tx=>{
   for(let id=1001;id<=1489;id++)await appendAccountEvidenceInTransaction(tx,proof(id));
 });
 assert.equal((await collectCatalogueEvidence(l)).length,4);
 await observeLocalAccountEvidence(l);
 const first=(await collectCatalogueEvidence(l)).find(entry=>entry.account==='1001');
 assert.ok(first);
 await pc1(con=>receive(con,[first]));
 const bulk=await deliver();
 assert.deepEqual(bulk,{state:'synced',checked:493,delivered:489,deferred:0});
 assert.equal((await deliver()).delivered,0);
 const counts=(await sql`SELECT count(*)::int AS proofs,count(r.evidence_id)::int AS receipts
   FROM player_account_evidence e LEFT JOIN account_evidence_local_receipts r
     ON r.evidence_id=e.id AND r.database_key=account_evidence_database_key()
   WHERE e.player_id BETWEEN 731 AND 1219`.execute(r)).rows;
 assert.deepEqual(counts,[{proofs:489,receipts:489}]);
 await l.transaction().execute(async tx=>{
   const repo=new IdentityRepository(tx);
   for(const id of [301,302,303,...Array.from({length:127},(_,i)=>1001+i)]){
     const {playerId,source,evidenceRef,knownAt,fetchedAt,eventAt}=proof(id);
     await repo.appendAlias({playerId,alias:'same alternate',evidenceRef,knownAt,fetchedAt,eventAt,
       source:id===302?'reviewed-current-profile-v1:stratz:player:302':source});
   }
 });
 const names=await collectPlayerAliases(l);
 assert.equal(names.length,129);
 assert.ok(!names.some(n=>n.account==='301'));
 const sendNames=()=>pc1(con=>syncPlayerAliases(l,con));
 const insertNames=(con,batch)=>sql`SELECT operations_sync.receive_player_aliases(${JSON.stringify(batch)}::jsonb)`.execute(con);
 await assert.rejects(as(r,'dota_registry_pc2',con=>insertNames(con,[names[0]])),{code:'42501'});
 await assert.rejects(pc1(con=>insertNames(con,[{...names[0],digest:'0'.repeat(64)}])),/invalid alias/);
 await sql`UPDATE players SET opendota_account_id=999 WHERE id=33`.execute(r);
 assert.deepEqual(await sendNames(),{state:'pending',checked:129,delivered:128,deferred:1});
 await sql`UPDATE players SET opendota_account_id=303 WHERE id=33`.execute(r);
 assert.equal((await sendNames()).delivered,1);
 const aliases=await sendNames();
 assert.deepEqual(aliases,{state:'synced',checked:129,delivered:0,deferred:0});
 assert.equal((await sql`SELECT DISTINCT player_id FROM player_alias_history WHERE alias='same alternate'`.execute(r)).rows.length,129);
 assert.equal((await sql`SELECT 1 FROM provider_player_links WHERE player_id IN (31,32,33)`.execute(r)).rows.length,0);
 assert.deepEqual(await new IdentityRepository(r).aliasesAsOf('32','2026-01-03T00:00:00.000Z'),[]);
 console.log(JSON.stringify({...result,catalogue:'verified',bulk,aliases}));
}catch(error){
 // Avoid printing child-process arguments, environment and connection strings.
 console.error('stage_check_test_failed',error.code??error.name,error.stderr?.toString().slice(-280)??error.message.slice(0,120));
 process.exitCode=1;
}finally{
 await Promise.allSettled([...sessions.map(client=>client.end()),...dbs.map(db=>db.destroy())]);
 if(started)execFileSync(exe('pg_ctl'),['-D',data,'-m','fast','-w','stop'],options);
 const target=await realpath(work);
 assert.equal(dirname(target),await realpath(tools));
 assert.equal(basename(target),basename(work));
 assert(basename(target).startsWith('stage-check-test-'));
 if((await readdir(target)).includes('data'))assert(!(await readdir(data)).includes('postmaster.pid'));
 await rm(target,{recursive:true,force:true});
}
