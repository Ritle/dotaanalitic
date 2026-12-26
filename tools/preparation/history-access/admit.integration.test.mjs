import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import pg from 'pg';
import {admit} from './admit.mjs';
import {fixture} from './fixtures.mjs';
import {sha} from '../../research/research-inputs.mjs';
import {exposure} from '../../research/descriptive-vps/feed.mjs';
import {readSharedExposure} from '../../research/shared-exposure.mjs';

async function setup(run){
 const base=process.env.TEST_DATABASE_URL;assert(base);
 assert(['localhost','127.0.0.1','[::1]'].includes(new URL(base).hostname),'local_test_database_required');
 const client=url=>new pg.Client({connectionString:url,connectionTimeoutMillis:10000,statement_timeout:15000});
 const admin=client(base);await admin.connect();
 const suffix=randomBytes(8).toString('hex'),name='codex_access_'+suffix,role='access_writer_'+suffix;
 const url=new URL(base);url.pathname='/'+name;const db=client(url.href),peer=client(url.href);
 let created=false,roleCreated=false;
 try{
  await admin.query('CREATE DATABASE '+name);created=true;await db.connect();await peer.connect();
  const missing=await admit(db,{metadataSha256:'a'.repeat(64)});
  assert.equal(missing.reason,'protection_registry_unavailable');
  await db.query(`CREATE FUNCTION guard_ingest_evidence_immutable() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'immutable'; END $$`);
  for(const file of ['075_shared_research_exposure.sql','076_shared_research_artifacts.sql','104_unrevealed_cohort_receipts.sql'])
   await db.query(await readFile(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  await db.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  const put=async object=>{
   const bytes=Buffer.from(JSON.stringify(object)),digest=sha(bytes);
   await db.query('INSERT INTO research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[digest,bytes]);return digest;
  };
  const f=fixture(new Date());f.policy.sourceRefs=[await put({_fixture:true,kind:'protection-review'})];
  const policySha=await put(f.policy),metadataSha=await put(f.metadata);
  assert.equal((await admit(db,{metadataSha256:metadataSha})).reason,'access_policy_not_selected');
  await db.query('INSERT INTO history_access_policy_head VALUES(true,$1,clock_timestamp())',[policySha]);
  await admin.query('CREATE ROLE '+role+' NOLOGIN');roleCreated=true;
  await db.query(`GRANT USAGE ON SCHEMA public TO ${role};
    GRANT SELECT ON research_artifacts,research_exposure_snapshots,research_cohort_receipts,research_cohort_claims,history_access_policy_head,history_access_admissions TO ${role};
    GRANT INSERT ON research_exposure_snapshots,history_access_admissions TO ${role};
    GRANT EXECUTE ON FUNCTION lock_history_access_registry() TO ${role}`);
  await run({db,peer,role,metadataSha,policySha,put,f});
 }finally{
  await db.end();await peer.end();
  if(created)await admin.query('DROP DATABASE '+name);
  if(roleCreated)await admin.query('DROP ROLE '+role);
  await admin.end();
 }
}
test('publication records a whole native series before feed access, is idempotent and uses restricted rights',async()=>setup(async({db,role,metadataSha})=>{
 await db.query('SET ROLE '+role);
 const preview=await admit(db,{metadataSha256:metadataSha});assert.equal(preview.admittedMaps,2);
 assert.equal((await db.query('SELECT count(*)::int n FROM research_exposure_snapshots')).rows[0].n,0);
 const first=await admit(db,{metadataSha256:metadataSha,expected:preview.context,commit:true});assert.equal(first.status,'published');
 const row=(await db.query('SELECT sha256,snapshot_text FROM research_exposure_snapshots')).rows[0];
 assert.deepEqual(exposure(row),['9001','9002']);
 assert.deepEqual(JSON.parse(row.snapshot_text).inventory.openDotaSeriesIds,['501']);
 assert.equal((await admit(db,{metadataSha256:metadataSha,expected:preview.context,commit:true})).status,'retry');
 const fresh=await admit(db,{metadataSha256:metadataSha});
 assert.equal((await admit(db,{metadataSha256:metadataSha,expected:fresh.context,commit:true})).status,'already_recorded');
 await assert.rejects(db.query('DELETE FROM history_access_policy_head'),{code:'42501'});
 await assert.rejects(db.query('DELETE FROM research_cohort_claims'),{code:'42501'});
 assert.equal((await db.query('SELECT count(*)::int n FROM research_exposure_snapshots')).rows[0].n,1);
 await assert.rejects(db.query('UPDATE history_access_admissions SET recorded_at=now()'),{code:'42501'});
}));

test('a concurrent registration wins before admission, and its sibling claim blocks the complete series',async()=>setup(async({db,peer,metadataSha,policySha})=>{
 const preview=await admit(db,{metadataSha256:metadataSha});
 await peer.query('BEGIN');await peer.query('SELECT lock_research_cohort_exposure()');
 const pending=admit(db,{metadataSha256:metadataSha,commit:true,expected:preview.context});
 await peer.query("INSERT INTO research_cohort_receipts VALUES('synthetic',repeat('a',64),$1,clock_timestamp())",[policySha]);
 await peer.query("INSERT INTO research_cohort_claims VALUES('bo3','map',9002,'synthetic')");
 await peer.query('COMMIT');
 assert.equal((await pending).status,'retry');
 const held=await admit(db,{metadataSha256:metadataSha});assert.equal(held.admittedMaps,0);assert.equal(held.reasons.protectedMaps,1);
 assert.equal((await db.query('SELECT count(*)::int n FROM research_exposure_snapshots')).rows[0].n,0);
}));

test('policy changes invalidate preview and an expired replacement cannot publish',async()=>setup(async({db,metadataSha,put,f})=>{
 const preview=await admit(db,{metadataSha256:metadataSha});
 f.policy.reviewedAt=new Date(Date.now()-7200000).toISOString();
 f.policy.expiresAt=new Date(Date.now()-3600000).toISOString();
 await db.query('UPDATE history_access_policy_head SET artifact_sha256=$1',[await put(f.policy)]);
 assert.equal((await admit(db,{metadataSha256:metadataSha,commit:true,expected:preview.context})).reason,'registry_changed');
 const current=await admit(db,{metadataSha256:metadataSha});
 assert.equal(current.status,'blocked');assert.equal(current.reasons.policy_not_current,1);
 assert.equal((await db.query('SELECT count(*)::int n FROM research_exposure_snapshots')).rows[0].n,0);
}));

test('failed receipt insert rolls exposure back in the same transaction',async()=>setup(async({db,role,metadataSha})=>{
 await db.query('REVOKE INSERT ON history_access_admissions FROM '+role);
 await db.query('SET ROLE '+role);
 const preview=await admit(db,{metadataSha256:metadataSha});
 await assert.rejects(admit(db,{metadataSha256:metadataSha,commit:true,expected:preview.context}),{code:'42501'});
 assert.equal((await db.query('SELECT count(*)::int n FROM research_exposure_snapshots')).rows[0].n,0);
 assert.equal((await db.query('SELECT count(*)::int n FROM history_access_admissions')).rows[0].n,0);
}));

test('a concurrent older registration reader sees committed exposure, never a pre-publication empty inventory',async()=>setup(async({db,peer,metadataSha})=>{
 const preview=await admit(db,{metadataSha256:metadataSha});
 let reached,release;
 const entered=new Promise(r=>reached=r),resume=new Promise(r=>release=r),query=db.query.bind(db);
 db.query=async (...args)=>{
  if(typeof args[0]==='string'&&args[0].startsWith('INSERT INTO research_exposure_snapshots')){reached();await resume;}
  return query(...args);
 };
 const pending=admit(db,{metadataSha256:metadataSha,commit:true,expected:preview.context});
 try{
  await Promise.race([entered,pending.then(()=>{throw Error('publisher_did_not_reach_insert');})]);
  await peer.query('BEGIN');const waiting=peer.query('SELECT lock_research_cohort_exposure()');
  release();assert.equal((await pending).status,'published');await waiting;
  const observed=await readSharedExposure(peer);
  assert.deepEqual(observed.inventory.openDotaSeriesIds,['501']);
  assert.notEqual(sha(JSON.stringify(observed.revisions)),preview.context.registrySha256);
  await peer.query('ROLLBACK');
 }finally{release();db.query=query;}
}));
