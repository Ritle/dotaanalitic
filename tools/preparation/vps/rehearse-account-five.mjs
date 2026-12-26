import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile,access} from 'node:fs/promises';
import {resolve,dirname,join,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {AccountFiveConflict,saveAccountFive,saveAccountFiveRoles,readAccountFive,withAccountFiveAuthority}
 from '../../../apps/api/dist/modules/upcoming/account-five-store.js';

// Restores schema only into a NEW loopback cluster. Never accepts a database URL.
const rolesMode=process.argv[5]==='--roles';
const workerMode=process.argv[5]==='--worker'||rolesMode;
assert(process.argv.length===5||process.argv.length===6&&workerMode,'Usage: rehearse-account-five.mjs PG16_BIN SCHEMA_SNAPSHOT REPORT.json [--worker|--roles]');
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const [bin,snapshot]=await Promise.all(process.argv.slice(2,4).map(p=>realpath(p)));
const reportFile=resolve(process.argv[4]);
await assert.rejects(access(reportFile),{code:'ENOENT'});
const metadata=JSON.parse(await readFile(join(snapshot,'metadata.json'),'utf8'));
assert.equal(metadata.format,'account-five-schema-snapshot-v1');assert.equal(metadata.database,'dota_operations_stage');
assert.match(metadata.version,/^16\./);assert.equal(metadata.migrations.at(-1).filename,'115_preparation_stage_check.sql');
const archive=await readFile(join(snapshot,'schema.dump'));
assert.equal(createHash('sha256').update(archive).digest('hex'),metadata.schemaSha256);
const migration='116_account_five_selections.sql',migrationSha='9e89c92dd4adce3f79d78e9c58cb6c2612982635e282bcb83e0a7eaa96e1d608';
assert.equal(createHash('sha256').update(await readFile(join(root,'packages/db/migrations',migration))).digest('hex'),migrationSha);
const env=Object.fromEntries(Object.entries(process.env).filter(([n])=>!/^PG|DATABASE_URL|PANDASCORE_SHARED_DATABASE_URL|RESEARCH_DATABASE_URL|LINEUP_SYNC_SSH_DIR|VITEST|NODE_ENV/.test(n)));
delete process.env.VITEST;delete process.env.NODE_ENV;delete process.env.LINEUP_SYNC_SSH_DIR;
const exe=n=>join(bin,n+(process.platform==='win32'?'.exe':''));
const options={windowsHide:true,stdio:'pipe',env,cwd:root,timeout:120000,maxBuffer:8*1024*1024};
assert.match(execFileSync(exe('initdb'),['--version'],options).toString(),/PostgreSQL\) 16\./);
const tools=join(root,'.tools');await mkdir(tools,{recursive:true});
const work=await mkdtemp(join(tools,'account-five-trial-')),data=join(work,'data');
const port=String(49000+randomBytes(2).readUInt16BE()%15000),password=randomBytes(24).toString('hex');
const target='dota_operations_stage',local='prep_trial_'+randomBytes(8).toString('hex');
const secret=new Map([['postgres',password],['dota_registry_pc1',randomBytes(24).toString('hex')],['dota_registry_pc2',randomBytes(24).toString('hex')]]);
const uri=(db,user='postgres')=>{const u=new URL('postgresql://127.0.0.1:'+port+'/'+db);u.username=user;u.password=secret.get(user);return u.href;};
const q=n=>'"'+n.replaceAll('"','""')+'"';
const clients=[],dbs=[],checks=[];let started=false,step='bootstrap';
const connection=async(db,user='postgres')=>{const c=new pg.Client({connectionString:uri(db,user)});await c.connect();clients.push(c);return c;};
const psql=(db,file)=>execFileSync(exe('psql'),['-X','-v','ON_ERROR_STOP=1','-f',file],{...options,env:{...env,PGHOST:'127.0.0.1',PGPORT:port,PGUSER:'postgres',PGPASSWORD:password,PGDATABASE:db}});
try{
 step='initialize isolated PostgreSQL';
 const passwordFile=join(work,'password');await writeFile(passwordFile,password,{mode:0o600});
 execFileSync(exe('initdb'),['-D',data,'-U','postgres','--no-locale','-E','UTF8','-A','scram-sha-256','--pwfile='+passwordFile],options);
 await rm(passwordFile);await writeFile(join(data,'postgresql.auto.conf'),"listen_addresses='127.0.0.1'\nport="+port+"\nunix_socket_directories=''\n");
 step='start isolated PostgreSQL';
 execFileSync(exe('pg_ctl'),['-D',data,'-l',join(work,'pg.log'),'-w','start'],{...options,stdio:'ignore'});started=true;
 const admin=await connection('postgres');
 step='verify isolated cluster';
 assert.equal(await realpath((await admin.query("SELECT current_setting('data_directory') p")).rows[0].p),await realpath(data));
 step='create rehearsal roles';
 for(const name of metadata.roles){assert.equal(typeof name,'string');assert(!name.startsWith('pg_')&&name!=='postgres');await admin.query('CREATE ROLE '+q(name)+' NOLOGIN');}
 for(const name of ['dota_registry_pc1','dota_registry_pc2'])await admin.query('ALTER ROLE '+q(name)+" LOGIN PASSWORD '"+secret.get(name)+"'");
 for(const m of metadata.memberships??[]){assert(metadata.roles.includes(m.member));assert(metadata.roles.includes(m.role));await admin.query('GRANT '+q(m.role)+' TO '+q(m.member));}
 await admin.query('CREATE DATABASE '+q(target)+' OWNER dota_operations_loader TEMPLATE template0');
 step='restore VPS schema';
 execFileSync(exe('pg_restore'),['--exit-on-error','--dbname='+target,join(snapshot,'schema.dump')],{...options,env:{...env,PGHOST:'127.0.0.1',PGPORT:port,PGUSER:'postgres',PGPASSWORD:password}});
 let control=await connection(target);
 for(const row of metadata.migrations)await control.query('INSERT INTO public.schema_migrations(filename,checksum,applied_at) VALUES($1,$2,$3)',[row.filename,row.checksum,row.appliedAt]);
 await control.query("INSERT INTO public.players(id,nickname,opendota_account_id) VALUES(999991,'Synthetic preserved player',999991)");
 const beforeLedger=(await control.query('SELECT filename,checksum,applied_at FROM public.schema_migrations ORDER BY filename')).rows;
 await copyFile(join(root,'tools/preparation/vps/install-account-five.sql'),join(work,'install-account-five.sql'));
 await copyFile(join(root,'packages/db/migrations',migration),join(work,migration));
 const install=db=>psql(db,join(work,'install-account-five.sql'));
 step='installer guards';
 assert.throws(()=>install('postgres'));checks.push('wrong_database_rejected');
 await control.query("UPDATE schema_migrations SET checksum=repeat('0',64) WHERE filename='115_preparation_stage_check.sql'");
 assert.throws(()=>install(target));assert.equal((await control.query("SELECT to_regclass('preparation_authority.account_five_selections') t")).rows[0].t,null);
 await control.query('UPDATE schema_migrations SET checksum=$1 WHERE filename=$2',[metadata.migrations.at(-1).checksum,metadata.migrations.at(-1).filename]);checks.push('changed_parent_rejected_without_table');
 await admin.query('ALTER ROLE dota_registry_pc2 NOLOGIN');assert.throws(()=>install(target));await admin.query('ALTER ROLE dota_registry_pc2 LOGIN');checks.push('invalid_operator_rejected');
 step='install twice';install(target);install(target);
 assert.deepEqual((await control.query('SELECT filename,checksum,applied_at FROM schema_migrations WHERE filename<>$1 ORDER BY filename',[migration])).rows,beforeLedger);
 assert.equal((await control.query("SELECT nickname FROM players WHERE id=999991")).rows[0].nickname,'Synthetic preserved player');checks.push('idempotent_install_old_ledger_and_sentinel_preserved');
 await control.end();clients.splice(clients.indexOf(control),1);
 await admin.query('CREATE DATABASE '+q(local)+' TEMPLATE '+q(target)+' OWNER dota_operations_loader');
 control=await connection(target);
 const pc1=createDatabase(uri(target,'dota_registry_pc1')),pc2=createDatabase(uri(target,'dota_registry_pc2'));dbs.push(pc1,pc2);
 const localUrl=uri(local);process.env.DATABASE_URL=localUrl;const localDb=createDatabase(localUrl);dbs.push(localDb);
 process.env.RESEARCH_DATABASE_URL=uri('dota_registry','dota_registry_pc1');
 // Deliberately different, overprivileged service connection: it must never be selected.
 process.env.PANDASCORE_SHARED_DATABASE_URL=uri(local);
 const scope={tournamentId:'99991',teamId:'99992'},at=new Date().toISOString();
 const snapshotFive={tournamentId:scope.tournamentId,providerTeamId:scope.teamId,rosterSha256:'a'.repeat(64),
  map:{id:'99993',provider:'valve',side:'radiant',teamId:'99994',startedAt:at,fetchedAt:at,sha256:'b'.repeat(64)},
  players:Array.from({length:5},(_,i)=>({accountId:String(99901+i),name:'Synthetic '+i,profile:{source:'opendota',fetchedAt:at,sha256:'c'.repeat(64)}})),basis:'owner_selected_map_participants'};
 const input=revision=>({requestId:randomUUID(),expectedRevision:revision,rosterSha256:snapshotFive.rosterSha256,mapId:'99993',side:'radiant',mapSha256:'b'.repeat(64),confirmedByOwner:true});
 step='two operator save and replay';
 const firstRequest=input(0),first=await withAccountFiveAuthority(localDb,db=>saveAccountFive(db,scope,firstRequest,snapshotFive));
 assert.equal(first.revision,1);assert.deepEqual(await readAccountFive(pc2,scope),first);assert.equal(await readAccountFive(localDb,scope),null);
 assert.equal((await control.query('SELECT writer FROM preparation_authority.account_five_selections WHERE revision=1')).rows[0].writer,'dota_registry_pc1');
 const a=input(1),b=input(1);const results=await Promise.allSettled([saveAccountFive(pc1,scope,a,snapshotFive),saveAccountFive(pc2,scope,b,snapshotFive)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert(results.find(r=>r.status==='rejected').reason instanceof AccountFiveConflict);
 assert.deepEqual(await saveAccountFive(pc2,scope,firstRequest,snapshotFive),first);
 await assert.rejects(saveAccountFive(pc2,scope,{...firstRequest,expectedRevision:2},snapshotFive),AccountFiveConflict);checks.push('two_logins_CAS_replay_shared_only');
 const roles=snapshotFive.players.map((p,i)=>({accountId:p.accountId,rolePos:i+1}));
 const roleRequest={requestId:randomUUID(),expectedRevision:2,roles,confirmedByOwner:true};
 const confirmed=await saveAccountFiveRoles(pc2,scope,roleRequest);assert.equal(confirmed.revision,3);assert.deepEqual(await readAccountFive(pc1,scope),confirmed);
 assert.equal((await control.query('SELECT writer FROM preparation_authority.account_five_selections WHERE revision=3')).rows[0].writer,'dota_registry_pc2');checks.push('roles_visible_to_both_server_writer');
 step='least privilege';
 for(const db of [pc1,pc2]){
  for(const statement of ['UPDATE preparation_authority.account_five_selections SET revision=7','DELETE FROM preparation_authority.account_five_selections','TRUNCATE preparation_authority.account_five_selections',
   "INSERT INTO preparation_authority.account_five_selections(writer) VALUES('forged')","INSERT INTO preparation_authority.account_five_selections(recorded_at) VALUES(now()-interval '1 year')"])
   await assert.rejects(sql.raw(statement).execute(db),{code:'42501'});
 }
 for(const role of ['dota-preparation','dota_operations_sync']){
  const c=await connection(target);await c.query('SET SESSION AUTHORIZATION '+q(role));
  await assert.rejects(c.query('SELECT * FROM preparation_authority.account_five_selections'),{code:'42501'});
  await assert.rejects(c.query('INSERT INTO preparation_authority.account_five_selections(revision) VALUES(4)'),{code:'42501'});
 }
 assert.equal((await control.query("SELECT count(*)::int n FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid='preparation_authority.account_five_selections'::regclass AND a.grantee=0")).rows[0].n,0);
 await assert.rejects(control.query('DELETE FROM preparation_authority.account_five_selections'));checks.push('immutable_no_destructive_rights_no_forged_audit_no_public_worker_sync');
 step='authority outage';
 delete process.env.RESEARCH_DATABASE_URL;await assert.rejects(withAccountFiveAuthority(localDb,db=>saveAccountFive(db,scope,input(0),snapshotFive)),/authority_not_configured/);
 const missing=new URL(uri('dota_registry','dota_registry_pc1'));missing.username='account_five_missing_operator';
 process.env.RESEARCH_DATABASE_URL=missing.href;await assert.rejects(withAccountFiveAuthority(localDb,db=>saveAccountFive(db,scope,input(0),snapshotFive)),{code:'28P01'});
 process.env.RESEARCH_DATABASE_URL=uri('dota_registry','dota_registry_pc2');
 await control.query('REVOKE INSERT(tournament_id,provider_team_id,revision,request_id,request,selection) ON preparation_authority.account_five_selections FROM dota_registry_pc2');
 await assert.rejects(withAccountFiveAuthority(localDb,db=>saveAccountFive(db,scope,input(3),snapshotFive)),{code:'42501'});
 assert.equal(await readAccountFive(localDb,scope),null);install(target);checks.push('authority_missing_or_denied_never_writes_local_copy');
 assert.deepEqual(await readAccountFive(pc1,scope),confirmed);
 let worker=null;
 if(workerMode){
  step='worker migration guards';
  const file='117_account_five_worker.sql',installer='install-account-five-worker.sql';
  const migrationSha256=createHash('sha256').update(await readFile(join(root,'packages/db/migrations',file))).digest('hex');
  assert.equal(migrationSha256,'a0524df2b2f2c2eb753372728baa800570ea51760db6554eb346f0359cc3020b');
  await copyFile(join(root,'packages/db/migrations',file),join(work,file));
  await copyFile(join(root,'tools/preparation/vps',installer),join(work,installer));
  const installWorker=database=>psql(database,join(work,installer));
  assert.throws(()=>installWorker('postgres'));
  await control.query("UPDATE schema_migrations SET checksum=repeat('0',64) WHERE filename=$1",[migration]);
  assert.throws(()=>installWorker(target));
  assert.equal((await control.query("SELECT to_regclass('preparation_authority.current_history_demands') t")).rows[0].t,null);
  await control.query('UPDATE schema_migrations SET checksum=$1 WHERE filename=$2',[migrationSha,migration]);
  const priorLedger=(await control.query('SELECT * FROM schema_migrations ORDER BY filename')).rows;
  step='worker migration and repeat';installWorker(target);installWorker(target);
  assert.deepEqual((await control.query('SELECT * FROM schema_migrations WHERE filename<>$1 ORDER BY filename',[file])).rows,priorLedger);
  checks.push('worker117_guards_idempotency_ledger_preserved');
  const c=await connection(target);await c.query('SET SESSION AUTHORIZATION "dota-preparation"');
  assert.equal((await c.query('SELECT * FROM preparation_authority.account_five_selections')).rows.length,3);
  await c.query('SELECT * FROM preparation_authority.current_history_demands');
  for(const statement of ['INSERT INTO preparation_authority.account_five_selections(revision) VALUES(4)',
   'UPDATE preparation_authority.account_five_selections SET revision=4','DELETE FROM preparation_authority.account_five_selections',
   'TRUNCATE preparation_authority.account_five_selections'])await assert.rejects(c.query(statement),{code:'42501'});
  for(const db of [pc1,pc2])await sql`SELECT * FROM preparation_authority.current_history_demands`.execute(db);
  step='worker restricted preparation';
  const sourceAt=new Date().toISOString();
  const body=JSON.stringify({data:[{providerTeamId:scope.teamId,name:'Synthetic',players:[]}],source:{provider:'pandascore',
   adapterVersion:'synthetic-v1',endpoint:'/tournaments/'+scope.tournamentId+'/rosters',fetchedAt:sourceAt,knownAt:null,
   payloadSha256:snapshotFive.rosterSha256,attempts:1,rateLimitRemaining:null}});
  await control.query("INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at) VALUES($1,1,now()+interval '1 hour',now())",[scope.tournamentId]);
  const receipt=(await control.query("INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at) VALUES($1,1,'pandascore',$2,$3,$4) RETURNING id",[scope.tournamentId,body,createHash('sha256').update(body).digest('hex'),sourceAt])).rows[0];
  const workerDb=createDatabase(uri(target));dbs.push(workerDb);
  const {prepareTeam}=await import('./cycle.mjs');
  const run=()=>workerDb.transaction().execute(async tx=>{
   await sql`SET LOCAL ROLE "dota-preparation"`.execute(tx);
   return prepareTeam(tx,randomUUID(),{tournamentId:scope.tournamentId,providerTeamId:scope.teamId},receipt.id);
  });
  assert.deepEqual(await run(),{status:'ready',reasons:[],changed:false});
  assert.equal((await c.query('SELECT * FROM preparation_authority.current_history_demands')).rows.length,1);
  await saveAccountFiveRoles(pc1,scope,{...roleRequest,requestId:randomUUID(),expectedRevision:3,roles:roles.map(p=>({...p,rolePos:6-p.rolePos}))});
  assert.equal((await c.query('SELECT * FROM preparation_authority.current_history_demands')).rows.length,0);
  assert.deepEqual(await run(),{status:'ready',reasons:[],changed:false});
  assert.equal((await c.query('SELECT * FROM preparation_authority.current_history_demands')).rows.length,1);
  assert.deepEqual(await readAccountFive(pc1,scope),await readAccountFive(pc2,scope));
  assert.equal((await c.query('SELECT * FROM preparation_authority.account_five_selections')).rows.length,4);
  checks.push('worker117_read_only_owner_data_restricted_cycle_revision_invalidation');
  worker={migrationSha256,installerSha256:createHash('sha256').update(await readFile(join(work,installer))).digest('hex')};
  if(rolesMode){
   step='shared role cache installer';
   for(const name of ['118_account_role_jobs.sql','install-account-roles.sql'])
    await copyFile(join(root,name.startsWith('118_')?'packages/db/migrations':'tools/preparation/vps',name),join(work,name));
   const installRoles=database=>psql(database,join(work,'install-account-roles.sql'));
   assert.throws(()=>installRoles('postgres'));
   const beforeRoles=(await control.query('SELECT * FROM preparation_authority.account_five_selections ORDER BY revision')).rows;
   installRoles(target);installRoles(target);
   const {accountRoleFrequency}=await import('../../../apps/api/dist/modules/upcoming/account-role-contract.js');
   const {readSharedAccountRoles}=await import('../../../apps/api/dist/modules/upcoming/account-role-shared.js');
   const ids=snapshotFive.players.map(p=>p.accountId).sort();
   const report=accountRoleFrequency(ids,1,[],new Date().toISOString(),0,'source_disabled'),text=JSON.stringify(report);
   await c.query("INSERT INTO preparation_authority.account_role_jobs(accounts,report_text,report_sha256,checked_at,expires_at) VALUES($1,$2,$3,$4,$4::timestamptz+interval '1 minute')",
    [JSON.stringify(ids),text,createHash('sha256').update(text).digest('hex'),report.checkedAt]);
   for(const db of [pc1,pc2]){
    assert.equal((await readSharedAccountRoles(db,confirmed)).reason,'source_disabled');
    await assert.rejects(sql`UPDATE preparation_authority.account_role_jobs SET report_text=NULL`.execute(db),{code:'42501'});
   }
   const sync=await connection(target);await sync.query('SET SESSION AUTHORIZATION dota_operations_sync');
   await assert.rejects(sync.query('SELECT * FROM preparation_authority.account_role_jobs'),{code:'42501'});
   await assert.rejects(c.query('UPDATE preparation_authority.account_five_selections SET revision=99'),{code:'42501'});
   await c.query('INSERT INTO public.role_profile_stratz_quota(singleton) VALUES(true) ON CONFLICT DO NOTHING');
   assert.deepEqual((await control.query('SELECT * FROM preparation_authority.account_five_selections ORDER BY revision')).rows,beforeRoles);
   checks.push('role118_idempotent_install_worker_writer_both_operators_read_only_sync_denied_owner_unchanged');
   step='projected archive grants';
   await admin.query('CREATE DATABASE dota_descriptive_history OWNER dota_descriptive_owner');
   const archiveControl=await connection('dota_descriptive_history');
   await archiveControl.query(`SET ROLE dota_descriptive_owner;
    CREATE TABLE descriptive_archive_control(singleton boolean,purpose text,revision int);
    INSERT INTO descriptive_archive_control VALUES(true,'descriptive-only',1);
    CREATE TABLE provider_ingest_receipts(canonical_match_id bigint,source_payload jsonb,fetched_at timestamptz,status text);
    CREATE TABLE descriptive_valve_receipts(match_id bigint,raw_body text,payload_sha256 text,fetched_at timestamptz,status text);
    INSERT INTO provider_ingest_receipts VALUES(1,'{"leagueid":99991}',now(),'accepted');`);
   psql('dota_descriptive_history',join(root,'tools/preparation/vps/account-role-archive.sql'));
   psql('dota_descriptive_history',join(root,'tools/preparation/vps/account-role-archive.sql'));
   const archiveReader=await connection('dota_descriptive_history');await archiveReader.query('SET SESSION AUTHORIZATION "dota-preparation"');
   assert.equal((await archiveReader.query('SELECT * FROM public.preparation_role_editions')).rows[0].league,'99991');
   await assert.rejects(archiveReader.query('SELECT * FROM public.provider_ingest_receipts'),{code:'42501'});
   checks.push('archive_projected_league_view_idempotent_raw_receipts_denied');
   worker.rolesMigrationSha256=createHash('sha256').update(await readFile(join(work,'118_account_role_jobs.sql'))).digest('hex');
  }
 }
 const applicationFiles=Object.fromEntries(await Promise.all(['apps/api/src/modules/upcoming/account-five-store.ts','apps/api/dist/modules/upcoming/account-five-store.js','apps/api/src/modules/lineup-sync/transport.ts','apps/api/dist/modules/lineup-sync/transport.js'].map(async path=>[path,createHash('sha256').update(await readFile(join(root,path))).digest('hex')])));
 const report={format:'account-five-deployment-rehearsal-v2',checkedAt:new Date().toISOString(),status:'passed',schemaSha256:metadata.schemaSha256,
  schemaCapturedAt:new Date(metadata.capturedAt).toISOString(),sourceVersion:metadata.version,migrationSha256:migrationSha,installerSha256:createHash('sha256').update(await readFile(join(work,'install-account-five.sql'))).digest('hex'),
  rehearsalSha256:createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex'),
  applicationBaseCommit:execFileSync('git',['rev-parse','HEAD'],options).toString().trim(),applicationFiles,
  sourceMigrations:metadata.migrations.length,checks,worker,operationalRowsExported:0,productionWrites:0,
  limitations:['Restored real VPS schema and migration ledger; all player/lineup rows synthetic.','Isolated local PostgreSQL 16, not a Linux production deployment.','No operator passwords copied; independent temporary logins used.','Four DL31 research migrations absent on VPS remain outside this targeted installer.']};
 await writeFile(reportFile,JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify(report));
}catch(error){console.error(JSON.stringify({status:'failed',step,code:error.code??error.name}));process.exitCode=1;}
finally{
 await Promise.allSettled(dbs.map(db=>db.destroy()));await Promise.allSettled(clients.map(c=>c.end()));
 if(started)execFileSync(exe('pg_ctl'),['-D',data,'-m','fast','-w','stop'],options);
 const resolved=await realpath(work);assert.equal(dirname(resolved),await realpath(tools));assert(basename(resolved).startsWith('account-five-trial-'));
 if((await readdir(resolved)).includes('data'))assert(!(await readdir(data)).includes('postmaster.pid'));
 await rm(resolved,{recursive:true,force:true});
}
