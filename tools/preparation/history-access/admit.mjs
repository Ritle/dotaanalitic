import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sha} from '../../research/research-inputs.mjs';
import {exposureSnapshot,fromKeys} from '../../research/shared-exposure.mjs';
import {decide,policySchema} from './policy.mjs';

const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
async function artifact(db,digest){
 assert(hash(digest),'invalid_artifact_key');
 const {rows:[row]}=await db.query('SELECT body FROM research_artifacts WHERE sha256=$1',[digest]);
 assert(row&&Buffer.isBuffer(row.body)&&row.body.length<=2097152&&sha(row.body)===digest,'artifact_unavailable');
 return JSON.parse(row.body);
}
const stop=reason=>({status:'blocked',reason,admittedMaps:0});

// Dedicated registry client. Publication precedes all public archive reads; the
// existing feed and intake worker consume the immutable exposure asynchronously.
export async function admit(db,{metadataSha256,commit=false,expected=null}){
 assert(hash(metadataSha256)&&typeof commit==='boolean','invalid_request');
 if(commit)assert(expected&&['policySha256','registrySha256','claimsSha256'].every(k=>hash(expected[k])),'preview_required');
 await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
 const finish=async result=>{await db.query('ROLLBACK');return result;};
 try{
  await db.query("SET LOCAL lock_timeout='3s'");
  await db.query("SET LOCAL statement_timeout='15s'");
  const {rows:[state]}=await db.query(`SELECT current_database() AS name,
   to_regclass('public.app_users') AS app,
   to_regclass('public.research_cohort_receipts') AS receipts,to_regclass('public.research_cohort_claims') AS claims,
   to_regclass('public.history_access_policy_head') AS policy,to_regclass('public.history_access_admissions') AS admissions`);
  assert((state.name==='dota_registry'||/^codex_access_[a-f0-9]{16}$/.test(state.name))&&!state.app,'wrong_registry');
  if(!state.receipts||!state.claims)return await finish(stop('protection_registry_unavailable'));
  if(!state.policy||!state.admissions)return await finish(stop('access_policy_not_installed'));
  await db.query('SELECT public.lock_history_access_registry()');
  const {rows:[head]}=await db.query('SELECT artifact_sha256 FROM history_access_policy_head WHERE singleton');
  if(!head)return await finish(stop('access_policy_not_selected'));
  const policy=policySchema.parse(await artifact(db,head.artifact_sha256));
  const sources=await db.query('SELECT sha256 FROM research_artifacts WHERE sha256=ANY($1::text[])',[policy.sourceRefs]);
  assert(sources.rows.length===new Set(policy.sourceRefs).size,'policy_sources_missing');
  const {rows:claims}=await db.query(`SELECT namespace,id FROM
    (SELECT DISTINCT namespace,external_id::text AS id FROM research_cohort_claims) c
    ORDER BY namespace,id COLLATE "C" LIMIT 200001`);
  const {rows:revisions}=await db.query('SELECT sha256 FROM research_exposure_snapshots ORDER BY sha256 COLLATE "C" LIMIT 5001');
  assert(claims.length<=200000&&revisions.length<=5000,'registry_capacity_exceeded');
  const context={policySha256:head.artifact_sha256,registrySha256:sha(JSON.stringify(revisions.map(r=>r.sha256))),
    claimsSha256:sha(JSON.stringify(claims))};
  if(expected&&Object.keys(context).some(k=>context[k]!==expected[k]))return await finish({status:'retry',reason:'registry_changed',context,admittedMaps:0});
  const {rows:[clock]}=await db.query('SELECT clock_timestamp() AS now');
  const decision=decide({policy,metadata:await artifact(db,metadataSha256),claimsInstalled:true,claims,now:clock.now.toISOString()});
  const result={status:decision.status,context,admittedMaps:decision.mapIds.length,series:decision.seriesIds.length,reasons:decision.reasons};
  if(!commit||decision.status!=='ready')return await finish({...result,published:false});
  const code=await Promise.all(['policy.mjs','admit.mjs','schema.sql','../vps/history-fill/audit.mjs',
   '../../research/research-inputs.mjs','../../../pnpm-lock.yaml']
   .map(async name=>[name,sha(await readFile(new URL(name,import.meta.url)))]));
  const codeSha256=sha(JSON.stringify(code));
  const requestSha256=sha(JSON.stringify({policy:context.policySha256,metadataSha256,claims:context.claimsSha256,codeSha256}));
  const {rows:[previous]}=await db.query('SELECT exposure_sha256 FROM history_access_admissions WHERE request_sha256=$1',[requestSha256]);
  if(previous)return await finish({...result,status:'already_recorded',published:false,exposureSha256:previous.exposure_sha256});
  const snapshot=await exposureSnapshot('series-review',{historyAccessCode:codeSha256,historyAccessRequest:requestSha256,
   policy:context.policySha256,metadata:metadataSha256,claims:context.claimsSha256,registryBefore:context.registrySha256},
   fromKeys(decision.mapIds,decision.seriesIds.map(id=>JSON.stringify(['opendota',id]))));
  const exposureSha256=sha(snapshot);
  await db.query('INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES($1,$2)',[exposureSha256,snapshot]);
  await db.query(`INSERT INTO history_access_admissions(request_sha256,exposure_sha256,policy_sha256,metadata_sha256,claims_sha256,registry_sha256)
    VALUES($1,$2,$3,$4,$5,$6)`,[requestSha256,exposureSha256,context.policySha256,metadataSha256,context.claimsSha256,context.registrySha256]);
  await db.query('COMMIT');
  return {...result,status:'published',published:true,exposureSha256};
 }catch(error){
  await db.query('ROLLBACK');
  if(['55P03','40P01','40001'].includes(error.code))return {status:'retry',reason:'registry_busy',admittedMaps:0};
  throw error;
 }
}
