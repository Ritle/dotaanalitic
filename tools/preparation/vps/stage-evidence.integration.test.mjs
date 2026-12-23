import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createDatabase,sql,IdentityRepository,appendAccountEvidenceInTransaction} from '../../../packages/db/dist/index.js';
import {collectStageEvidence} from './stage-evidence-export.mjs';
import {runTrial} from './stage-evidence-trial.mjs';
import {prepareTeam} from './cycle.mjs';
import {GeneralLineups} from '../../../apps/api/dist/modules/lineup-sync/general.js';

// The operator verified five players locally, but the worker still lacks two
// numeric identities. A saved general template must not bypass that check.
async function syntheticOwner(db){
 const owner=randomUUID(),scope={tournamentId:'901',providerTeamId:'701'};
 await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-owner',repeat('x',40))`.execute(db);
 const players=Array.from({length:5},(_,i)=>({providerPlayerId:String(801+i),accountId:String(101+i),
   playerId:String(11+i),identityStatus:'verified'}));
 for(const p of players.slice(2)){
  await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${p.playerId},${'Player '+p.playerId},${p.accountId})`.execute(db);
  await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
    VALUES(${p.playerId},'opendota',${p.accountId},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
 }
 const general=new GeneralLineups(fn=>fn(db)),token=randomUUID();
 const save=()=>general.write({providerTeamId:scope.providerTeamId,usable:true,players},token,0,
   players.map((p,i)=>({playerId:p.playerId,rolePos:5-i})),true);
 assert.equal(await save(),1);
 assert.equal(await save(),1);
 const now=new Date(Date.now()-1000).toISOString();
 const body=JSON.stringify({data:[{providerTeamId:scope.providerTeamId,name:'Synthetic',
   players:players.map(p=>({providerPlayerId:p.providerPlayerId,name:'Player '+p.playerId}))}],
   source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:'/tournaments/901/rosters',
    fetchedAt:now,knownAt:null,payloadSha256:'c'.repeat(64),attempts:1,rateLimitRemaining:null}});
 await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until) VALUES(901,1,now()+interval '1 hour')`.execute(db);
 const [receipt]=(await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
   VALUES(901,1,'shared',${body},${createHash('sha256').update(body).digest('hex')},${now}) RETURNING id::text`.execute(db)).rows;
 return ()=>db.transaction().execute(tx=>prepareTeam(tx,owner,scope,receipt.id));
}

test('trial rejects production targets and invalid scope before connecting',async()=>{
 for(const args of [['dota_operations_stage','1','2','verified'],['dota_operations_stage','1','2','confirmed'],
   ['prep_trial_0000000000000000','1','2','apply'],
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
  const prepare=await syntheticOwner(target);
  assert.deepEqual(await prepare(),{status:'review',changed:false,reasons:['identity_unverified']});
  assert.equal((await sql`SELECT 1 FROM preparation_authority.decisions`.execute(target)).rows.length,0);
  transfer(batch);transfer(batch);
  assert.deepEqual(await prepare(),{status:'ready',changed:true,reasons:[]});
  assert.deepEqual(await prepare(),{status:'ready',changed:false,reasons:[]});
  const decisions=await sql`SELECT revision,selection FROM preparation_authority.decisions`.execute(target);
  assert.equal(decisions.rows.length,1);
  assert.equal(decisions.rows[0].revision,1);
  assert.deepEqual(decisions.rows[0].selection.players.map(p=>[p.accountId,p.rolePos]),
    [['101',5],['102',4],['103',3],['104',2],['105',1]]);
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
