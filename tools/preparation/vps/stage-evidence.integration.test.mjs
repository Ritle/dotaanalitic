import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createDatabase,sql,IdentityRepository,appendAccountEvidenceInTransaction} from '../../../packages/db/dist/index.js';
import {collectStageEvidence} from './stage-evidence-export.mjs';
import {runTrial} from './stage-evidence-trial.mjs';

test('trial rejects production targets and invalid scope before connecting',async()=>{
 for(const args of [['dota_operations_stage','1','2','verified'],['prep_trial_0000000000000000','1','2','apply'],
   ['prep_trial_0000000000000000','1','0','missing']])await assert.rejects(runTrial(...args),/invalid_scope/);
 for(const ids of [[],['1','1'],['1','2','3'],['0']])await assert.rejects(collectStageEvidence(null,ids));
});

test('verified primary evidence crosses only into a trial copy, atomically and with separate receipts',async()=>{
 const base=new URL(process.env.DATABASE_URL);
 assert.ok(['127.0.0.1','localhost'].includes(base.hostname));
 const admin=createDatabase(base.href);
 const created=[];
 async function fresh(){
  const name='prep_trial_'+randomBytes(8).toString('hex');
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
  const url=new URL(base);url.pathname='/'+name;
  const db=createDatabase(url.href);
  created.push({name,db});
  execFileSync(process.execPath,['scripts/migrate.mjs'],{windowsHide:true,stdio:'pipe',env:{...process.env,DATABASE_URL:url.href}});
  await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(11,'One',101),(12,'Two',102)`.execute(db);
  return {name,db};
 }
 try{
  const {db:source}=await fresh(),{db:target,name}=await fresh();
  const proof=id=>({playerId:String(id-90),provider:'opendota',externalAccountId:String(id),status:'verified',
   eventAt:null,knownAt:null,fetchedAt:'2026-01-01T10:00:00.000Z',
   evidenceRef:'review-sha256:'+'1'.repeat(64)+';payload-sha256:'+'2'.repeat(64)+';account:'+id,
   source:'reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers'});
  await source.transaction().execute(tx=>appendAccountEvidenceInTransaction(tx,proof(101)));
  await assert.rejects(collectStageEvidence(source,['101']),/primary_receipt_required/);
  await new IdentityRepository(source).appendAccountEvidence(proof(102));
  const batch=await collectStageEvidence(source,['101','102']);
  const script=await readFile(new URL('stage-evidence-trial.sql',import.meta.url),'utf8');
  function transfer(items,dbName=name){
   const data=Buffer.from(JSON.stringify(items)).toString('base64');
   const url=new URL(base);url.pathname='/'+name;
   return execFileSync(process.env.PSQL_BINARY??'psql',['-X','-qAt','-v','target='+dbName,'-v','bundle='+data],
    {windowsHide:true,input:script,stdio:'pipe',env:{...process.env,PGHOST:url.hostname,PGPORT:url.port,PGDATABASE:name,
     PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password)}});
  }
  assert.throws(()=>transfer(batch,'another_db'),/wrong_database/);
  assert.throws(()=>transfer([batch[0],batch[0]]),/invalid_scope/);
  assert.throws(()=>transfer([batch[0],{...batch[1],digest:'0'.repeat(64)}]),/invalid_evidence/);
  await sql`UPDATE players SET opendota_account_id=103 WHERE id=12`.execute(target);
  assert.throws(()=>transfer(batch),/identity_conflict/);
  assert.equal((await sql`SELECT id FROM player_account_evidence`.execute(target)).rows.length,0);
  await sql`UPDATE players SET opendota_account_id=102 WHERE id=12`.execute(target);
  transfer(batch);transfer(batch);
  assert.deepEqual(await collectStageEvidence(target,['101','102']),batch);
  const counts=(await sql`SELECT (SELECT count(*)::int FROM player_account_evidence) AS facts,
   (SELECT count(*)::int FROM account_evidence_local_receipts) AS receipts,
   (SELECT count(*)::int FROM provider_player_links) AS links`.execute(target)).rows[0];
  assert.deepEqual(counts,{facts:2,receipts:2,links:0});
  await new IdentityRepository(source).appendAccountEvidence({...proof(101),status:'rejected'});
  await assert.rejects(collectStageEvidence(source,['101']),/ambiguous_evidence/);
 }finally{
  for(const {db,name} of created){
   await db.destroy();
   await sql`DROP DATABASE ${sql.id(name)} WITH (FORCE)`.execute(admin);
  }
  await admin.destroy();
 }
});
