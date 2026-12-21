import {test,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {sql,RosterCatalogueRepository,PreparationAuthority} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {LineupTemplateRepository} from '../src/modules/catalog/lineup-templates-repository';
import {capturePreparationMigration,planPreparationMigration,preparationMigrationAccess} from '../src/modules/upcoming/preparation-migration';
import {runLocalRestoreDrill} from '../../../scripts/lib/local-restore-drill.mjs';
import {importOwnerHistorySql,ownerSourceDigest,ownerArchiveDigest} from '../../../tools/preparation/owner-history.mjs';
const root=fileURLToPath(new URL('../../../',import.meta.url)),scope={tournamentId:'77',providerTeamId:'700'};
async function fixture(base:number,reverse=false){
 const temp=await testDatabase(),db=temp.db,owner=randomUUID(),teamId=String(base);
 await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-migration',repeat('x',40))`.execute(db);
 await sql`INSERT INTO teams(id,name) VALUES(${base},'Synthetic migration')`.execute(db);
 const players=Array.from({length:5},(_,i)=>({playerId:String(base+10+i),providerPlayerId:String(800+i),accountId:String(2000+i),rolePos:reverse?5-i:i+1}));
 for(const p of players){
  await sql`INSERT INTO players(id,nickname) VALUES(${p.playerId}::bigint,'Synthetic')`.execute(db);
  await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
   VALUES(${p.playerId}::bigint,'opendota',${p.accountId},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
 }
 const at='2026-01-01T00:00:00.000Z',hash='a'.repeat(64);
 await new RosterCatalogueRepository(db).save(owner,{requestId:randomUUID(),providerTeamId:'700',teamId,expectedRevision:0,
  players:players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,localPlayerId:p.playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null},
  {providerTeamId:'700',teamId,teamName:'Synthetic',revision:1,recordedAt:at,usable:true,
   players:players.map(({rolePos,...p})=>({...p,name:'Synthetic',proMaps:0,identityStatus:'verified' as const})),
   source:{provider:'local',fetchedAt:at,payloadSha256:hash,rosterFetchedAt:at,rosterSha256:hash}});
 await new LineupTemplateRepository(db).save(owner,teamId,{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
  lineup:players.map(({playerId,rolePos})=>({playerId,rolePos}))});
 return {...temp,owner,players,teamId};
}
const capture=(f:Awaited<ReturnType<typeof fixture>>)=>capturePreparationMigration(f.db,f.owner);
test('PC1 history is pinned, repeatable and isolated from tournament decisions',async()=>{
 const f=await fixture(500),db=f.db;
 try{
  const digest=async(query:string)=>(await sql.raw<{digest:string}>(query).execute(db)).rows[0]!.digest;
  const transfer=(sha:string)=>db.transaction().execute(async tx=>{
   await sql.raw(importOwnerHistorySql(sha)).execute(tx);
  });
  const read=async()=>(await sql`SELECT * FROM preparation_authority.pc1_general_templates`.execute(db)).rows;
  const first=await digest(ownerSourceDigest);
  await transfer(first);
  await transfer(first);
  expect(await digest(ownerArchiveDigest)).toBe(first);
  expect(await read()).toMatchObject([{provider_team_id:'700',role_revision:1,
   lineup:f.players.map(p=>({accountId:p.accountId,providerPlayerId:p.providerPlayerId,role:p.rolePos}))}]);
  const repo=new LineupTemplateRepository(db);
  const lineup=f.players.map(p=>({playerId:p.playerId,rolePos:6-p.rolePos}));
  await repo.save(f.owner,f.teamId,{requestId:randomUUID(),confirmedByOwner:true,expectedRevision:0,lineup,scope:{...scope,bindingRevision:1}});
  expect(await digest(ownerSourceDigest)).toBe(first);
  await sql`INSERT INTO players(id,nickname) VALUES(599,'Synthetic replacement')`.execute(db);
  lineup[0]!.playerId='599';
  await repo.save(f.owner,f.teamId,{requestId:randomUUID(),confirmedByOwner:true,expectedRevision:1,lineup});
  await expect(transfer(first)).rejects.toThrow('owner_history_source_changed');
  expect(await digest(ownerArchiveDigest)).toBe(first);
  await transfer(await digest(ownerSourceDigest));
  expect(await read()).toMatchObject([{provider_team_id:'700',role_revision:null,lineup:null}]);
  expect((await sql`SELECT * FROM preparation_authority.pc1_owner_history`.execute(db)).rows).toHaveLength(3);
  await expect(sql`DELETE FROM preparation_authority.pc1_owner_history`.execute(db)).rejects.toThrow();
  expect((await sql`SELECT * FROM preparation_authority.decisions`.execute(db)).rows).toHaveLength(0);
 }finally{await f.close();}
},90000);
test('migration snapshot needs no match-history grants while the ordinary catalogue still reads real counts',async()=>{
 const a=await fixture(500),role='prep_read_'+randomUUID().replaceAll('-','');
 let created=false;
 try{
  await sql`CREATE ROLE ${sql.id(role)} NOLOGIN`.execute(a.db);created=true;
  await sql`GRANT USAGE ON SCHEMA public,preparation_authority TO ${sql.id(role)}`.execute(a.db);
  await sql`GRANT SELECT ON ALL TABLES IN SCHEMA public,preparation_authority TO ${sql.id(role)}`.execute(a.db);
  await sql`REVOKE SELECT ON matches,match_players FROM ${sql.id(role)}`.execute(a.db);
  const expected=await capture(a);
  await a.db.connection().execute(async db=>{
   await sql`SET ROLE ${sql.id(role)}`.execute(db);
   try{
    expect(await preparationMigrationAccess(db)).toMatchObject({readable:true,missing:[]});
    expect((await capturePreparationMigration(db,a.owner)).stateSha256).toBe(expected.stateSha256);
    const lean=await new RosterCatalogueRepository(db).latestSelection(a.owner,'700');
    expect(lean?.players[0]).not.toHaveProperty('proMaps');
    await expect(new RosterCatalogueRepository(db).latest(a.owner,'700')).rejects.toMatchObject({code:'42501'});
   }finally{await sql`RESET ROLE`.execute(db);}
  });
  await sql`REVOKE SELECT ON player_account_evidence FROM ${sql.id(role)}`.execute(a.db);
  await a.db.connection().execute(async db=>{
   await sql`SET ROLE ${sql.id(role)}`.execute(db);
   try{expect(await preparationMigrationAccess(db)).toMatchObject({readable:false,missing:[{table:'public.player_account_evidence'}]});}
   finally{await sql`RESET ROLE`.execute(db);}
  });
  const directory=await mkdtemp(root+'.tools/preparation-migration-denied-'),scopes=directory+'/scopes.json',output=directory+'/report.json';
  const {writeFile}=await import('node:fs/promises');await writeFile(scopes,JSON.stringify([scope]));
  const restricted=new URL(a.url);restricted.searchParams.set('options','-c role='+role);
  const result=spawnSync(process.execPath,['tools/preparation/migration-plan.mjs','--source-owner',a.owner,'--target-owner',a.owner,'--scopes',scopes,'--output',output],
   {cwd:root,windowsHide:true,encoding:'utf8',timeout:30000,env:{...process.env,DATABASE_URL:a.url,PREPARATION_TARGET_DATABASE_URL:restricted.href}});
  expect(result.status).toBe(0);
  expect(JSON.parse(await readFile(output,'utf8'))).toMatchObject({format:'preparation-migration-blocked-v1',target:null,ownerMappingVerified:false,
   blockers:['target_read_access_missing'],targetAccess:{missing:[{table:'public.player_account_evidence'}]}});
  expect((await new RosterCatalogueRepository(a.db).latest(a.owner,'700'))?.players[0]?.proMaps).toBe(0);
 }finally{if(created){await sql`DROP OWNED BY ${sql.id(role)}`.execute(a.db);await sql`DROP ROLE ${sql.id(role)}`.execute(a.db);}await a.close();}
},90000);
test('explicit cross-database owner mapping preserves PC1 roles, old source clocks and global templates without writes',async()=>{
 const a=await fixture(500),b=await fixture(900,true);
 try{
  const before=await capture(a),target=await capture(b),plan=planPreparationMigration(before,target,[scope]);
  expect(plan).toMatchObject({dryRun:true,executable:false,mapping:{sourceOwnerId:a.owner,targetOwnerId:b.owner},
   entries:[{action:'prefer_pc1_review',preferredOrigin:'pc1',sourceScope:'global_template',expectedRevision:0}]});
  expect(plan.entries[0]!.players).toEqual(a.players.map(({playerId,...p})=>p));
  expect(plan.preservedOutsideAuthority.sourceGlobal).toHaveLength(1);
  expect(JSON.stringify(before.proofs)).toContain('2026-01-01T00:00:00.000Z');
  expect(before.proofs.filter(p=>p.table==='roles')).toHaveLength(1);
  expect((await capture(a)).stateSha256).toBe(before.stateSha256);
  expect((await capture(b)).stateSha256).toBe(target.stateSha256);
  await expect(capturePreparationMigration(a.db,b.owner)).rejects.toThrow('migration_owner_mismatch');
  expect(()=>planPreparationMigration(before,target,[scope,scope])).toThrow('migration_duplicate_scope');
  expect(()=>planPreparationMigration({...before,ownerId:b.owner},target,[scope])).toThrow('migration_inventory_changed');
  const directory=await mkdtemp(root+'.tools/preparation-migration-cli-');
  const scopes=directory+'/scopes.json',output=directory+'/report.json';
  const {writeFile}=await import('node:fs/promises');await writeFile(scopes,JSON.stringify([scope]));
  const args=['tools/preparation/migration-plan.mjs','--source-owner',a.owner,'--target-owner',b.owner,'--scopes',scopes,'--output',output];
  const options={cwd:root,windowsHide:true,encoding:'utf8' as const,timeout:30000,env:{...process.env,DATABASE_URL:a.url,PREPARATION_TARGET_DATABASE_URL:b.url}};
  const out=execFileSync(process.execPath,args,options);expect(JSON.parse(out)).toMatchObject({dryRun:true,teams:1});
  const body=await readFile(output);expect(createHash('sha256').update(body).digest('hex')).toBe(JSON.parse(out).sha256);
  const overwrite=spawnSync(process.execPath,args,options);expect(overwrite.status).toBe(1);expect(await readFile(output)).toEqual(body);
  const apply=spawnSync(process.execPath,[...args,'--apply'],options);expect(apply.status).toBe(1);expect(apply.stderr).not.toContain(a.url);
  expect((await capture(a)).stateSha256).toBe(before.stateSha256);expect((await capture(b)).stateSha256).toBe(target.stateSha256);
 }finally{await b.close();await a.close();}
},90000);

test('scoped incomplete roles never fall back to a general five; destination authority and missing schemas are explicit',async()=>{
 const a=await fixture(500),b=await fixture(900);
 try{
  await new LineupTemplateRepository(a.db).save(a.owner,a.teamId,{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
   scope:{...scope,bindingRevision:1},lineup:a.players.map(({playerId,rolePos})=>({playerId,rolePos:6-rolePos}))});
  const source=await capture(a),target=await capture(b),plan=planPreparationMigration(source,target,[scope,{...scope,tournamentId:'88'}]);
  expect(plan.entries[0]).toMatchObject({sourceScope:'tournament',action:'prefer_pc1_review'});
  expect(plan.entries[0]!.players?.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
  expect(plan.entries[1]).toMatchObject({sourceScope:'global_template',action:'seed_owner_candidate'});
  const now=new Date(Date.now()-1000).toISOString(),hash='a'.repeat(64);
  await new PreparationAuthority(b.db).owner(b.owner,{requestId:randomUUID(),expectedRevision:0,scope,selection:{
   players:b.players.map(({playerId,...p})=>p),policyVersion:'synthetic-migration',
   source:{rosterSha256:hash,identityProofSha256:hash,roleProofSha256:hash,observedAt:now,knownAt:null,fetchedAt:now}}});
  expect(planPreparationMigration(source,await capture(b),[scope]).entries[0]).toMatchObject({action:'authority_conflict_review',expectedRevision:1});
  expect(planPreparationMigration(await capture(b),await capture(b),[scope]).entries[0]!.action).toBe('retain_owner');
  // A scoped role for a different five must block fallback to the otherwise valid general template.
  await sql`INSERT INTO players(id,nickname) VALUES(999,'Synthetic replacement')`.execute(a.db);
  const invalid=a.players.map(({playerId,rolePos},i)=>({playerId:i===0?'999':playerId,rolePos}));
  await sql`INSERT INTO owner_lineup_templates(team_id,revision,owner_user_id,owner_login,request_id,lineup,request)
   VALUES(${a.teamId}::bigint,3,${a.owner}::uuid,'synthetic-migration',${randomUUID()}::uuid,${JSON.stringify(invalid)}::jsonb,
    ${JSON.stringify({scope:{...scope,bindingRevision:1}})}::jsonb)`.execute(a.db);
  expect(planPreparationMigration(await capture(a),target,[scope]).entries[0]).toMatchObject({action:'source_incomplete',players:null});
  expect(planPreparationMigration(source,target,[{...scope,providerTeamId:'701'}]).entries[0]!.action).toBe('source_missing');
  // Only this disposable target is changed to model an uninstalled deployment.
  await sql`DROP SCHEMA preparation_authority CASCADE`.execute(b.db);
  expect(planPreparationMigration(source,await capture(b),[scope]).blockers).toContain('target_authority_schema_absent');
 }finally{await b.close();await a.close();}
},90000);

test('native backup/restore preserves authority decisions, request replay and full immutable validation receipts',async()=>{
 const a=await fixture(500);
 try{
  const now=new Date(Date.now()-1000).toISOString(),hash='a'.repeat(64),requestId=randomUUID();
  const command={requestId,expectedRevision:0,scope,selection:{players:a.players.map(({playerId,...p})=>p),policyVersion:'synthetic-restore',
   source:{rosterSha256:hash,identityProofSha256:hash,roleProofSha256:hash,observedAt:now,knownAt:null,fetchedAt:now}}};
  const saved=await new PreparationAuthority(a.db).automatic(a.owner,command),body='{"format":"synthetic-only-receipt"}';
  await sql`INSERT INTO preparation_authority.validation_receipts(owner_id,request_id,input,evidence_text,evidence_sha256)
   VALUES(${a.owner}::uuid,${requestId}::uuid,'{}',${body},${createHash('sha256').update(body).digest('hex')})`.execute(a.db);
  const before=await capture(a),pgBin=process.env.PG_BIN||fileURLToPath(new URL('../../../../dotaanalitic/.tools/pgsql/bin/',import.meta.url));
  const r=await runLocalRestoreDrill({databaseUrl:a.url,pgBin},async(db:typeof a.db)=>{
   const restored=await capturePreparationMigration(db,a.owner);expect(restored.decisions).toEqual(before.decisions);expect(restored.proofs).toEqual(before.proofs);
   expect(await new PreparationAuthority(db).automatic(a.owner,command)).toEqual(saved);
   const receipt=(await sql<{evidence_text:string}>`SELECT evidence_text FROM preparation_authority.validation_receipts`.execute(db)).rows;
   expect(receipt).toEqual([{evidence_text:body}]);
   await expect(sql`UPDATE preparation_authority.validation_receipts SET evidence_text='{}'`.execute(db)).rejects.toThrow();
   await expect(sql`DELETE FROM preparation_authority.decisions`.execute(db)).rejects.toThrow();
  });
  expect(r.report).toMatchObject({status:'verified',targetDropped:true});expect((await capture(a)).stateSha256).toBe(before.stateSha256);
 }finally{await a.close();}
},120000);
