import assert from 'node:assert/strict';
import {readFile,stat,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,IdentityProvisioner,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {pinned,sha} from './research-inputs.mjs';
import {matchEvidence,readConfirmedRows} from './preview-2023-pc2-player-card-plan.mjs';

const working='dota_analytics_current', separate='pc2_epl_playin_bo3';
const csvPath='docs/bo3-steam-id-review-2023.csv';
const previewPath='.tools/epl-monitor-preparation/bo3-2023-pc2-player-card-preview-20261210.json';
const previewSha='65ccc7a976716ebb76c3a8f7f42ce795bcd393b5d0987833b0717e2ca415a03f';
const digest=/^[a-f0-9]{64}$/;
export function validateApplyInput(report,csv){
  assert(report.format==='bo3-2023-pc2-player-card-preview-v1'&&report.databaseWrites===0&&
    report.targetOutcomesRead===false&&report.registrationPerformed===false,'not the read-only preview');
  assert(report.csv.path===csvPath&&report.csv.sha256===sha(csv),'owner CSV changed after preview');
  const scope=readConfirmedRows(csv.toString('utf8')), initial=report.sources[working];
  assert(scope.size===10&&initial.database===working&&initial.readOnly===true&&
    initial.status==='ready'&&initial.summary.accounts===10&&!initial.summary.blocked.length,'main database plan is not ready');
  assert.deepEqual(report.accounts.map(r=>[r.steam32,r.nick]),[...scope]);
  const batches=matchEvidence(scope,initial.plans);
  assert(initial.plans.every(({plan})=>plan.status==='ready'&&plan.identityRevision===initial.identityRevision&&
    digest.test(plan.fingerprint)&&plan.rows.every(r=>r.action==='create'&&!r.reasons.length)),
    'the approved preview is not a clean create plan');
  return {scope,batches,initial};
}

const localConnection=()=>{
  const url=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.pathname==='/'+working&&
    !url.searchParams.has('host')&&!url.searchParams.has('options'),'unexpected local PostgreSQL connection');
  return url.href;
};
function scopedPlan(plan){
  const {fingerprint:_fingerprint,identityRevision:_identityRevision,...fields}=plan;
  return fields;
}
async function captureScope(uri,name,scope,plans){
  const db=createDatabase(uri);
  try{
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows:[t]}=await sql`SELECT current_database() AS database, transaction_timestamp() AS "observedAt",
        revision::text AS "identityRevision" FROM identity_registry_state WHERE singleton`.execute(tx);
      assert.equal(t.database,name);
      const ids=[...scope.keys()];
      const observations=Map.groupBy(await readAccountEvidence(tx,ids),p=>p.externalAccountId);
      const {rows:players}=await sql`SELECT id::text,nickname,opendota_account_id::text AS steam32,steam64_id AS steam64
        FROM players WHERE opendota_account_id::text=ANY(${ids}::text[]) ORDER BY id`.execute(tx);
      const {rows:aliases}=await sql`SELECT p.opendota_account_id::text AS steam32,a.alias,a.id::text AS "aliasId"
        FROM player_alias_history a JOIN players p ON p.id=a.player_id
        WHERE p.opendota_account_id::text=ANY(${ids}::text[]) ORDER BY a.id`.execute(tx);
      const rows=ids.map(account=>{
        const proof=resolveIdentity(observations.get(account)??[],account,null);
        const card=players.find(p=>p.steam32===account)??null;
        return {account,alias:scope.get(account),status:proof.status,playerId:proof.playerId,card,
          proofs:proof.observationIds,aliases:aliases.filter(x=>x.steam32===account&&x.alias===scope.get(account))};
      });
      const service=new IdentityProvisioner(tx);
      const replay=[];
      for(const batch of plans){
        const p=await service.preview(batch);
        replay.push({status:p.status,plannedPlayers:p.plannedPlayers,plannedAccountProofs:p.plannedAccountProofs,
          plannedAliases:p.plannedAliases});
      }
      return {...t,observedAt:t.observedAt.toISOString(),rows,replay};
    });
  }finally{await db.destroy();}
}
function noWork(p){return p.status==='already_applied'&&!p.plannedPlayers&&!p.plannedAccountProofs&&!p.plannedAliases;}
async function applyMain(uri,{scope,batches,initial}){
  const db=createDatabase(uri);
  try{
    return await db.transaction().execute(async tx=>{
      await sql`SET LOCAL lock_timeout='5s'`.execute(tx);
      await sql`SET LOCAL statement_timeout='15s'`.execute(tx);
      const {rows:[{database}]}=await sql`SELECT current_database() AS database`.execute(tx);
      assert.equal(database,working);
      const lockOrder=[...scope.keys()].sort((a,b)=>BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0);
      for(const a of lockOrder)await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+a},0))`.execute(tx);
      await sql`LOCK TABLE teams,players,player_external_accounts,player_account_evidence,player_alias_history IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
      const service=new IdentityProvisioner(tx);
      const initialRead=[];
      for(const batch of batches)initialRead.push(await service.preview(batch));
      if(initialRead.every(noWork))return {status:'already_applied',written:{players:0,accountProofs:0,aliases:0}};
      for(const [i,p] of initialRead.entries()){
        assert.equal(p.status,'ready','review needed before any write');
        assert.equal(p.fingerprint,initial.plans[i].plan.fingerprint,'confirmed preview changed before write');
      }
      const written={players:0,accountProofs:0,aliases:0};
      for(const [i,batch] of batches.entries()){
        const fresh=await service.preview(batch);
        // Earlier approved batches bump the revision, but may not change later account decisions.
        assert.deepEqual(scopedPlan(fresh),scopedPlan(initialRead[i]),'another account decision changed');
        const result=await service.apply(batch,fresh.fingerprint);
        assert.equal(result.status,'applied');
        written.players+=result.playersCreated;
        written.accountProofs+=result.accountProofsAdded;
        written.aliases+=result.aliasesAdded;
      }
      assert.deepEqual(written,{players:10,accountProofs:10,aliases:10});
      for(const batch of batches)assert(noWork(await service.preview(batch)),'unfinished account decision');
      return {status:'applied',written};
    });
  }finally{await db.destroy();}
}

async function run(path){
  try{await stat(path);throw Error('receipt already exists');}catch(e){if(e.code!=='ENOENT')throw e;}
  const [preview,csv]=await Promise.all([pinned(previewPath,previewSha),readFile(csvPath)]);
  const params=validateApplyInput(preview,csv);
  const local=localConnection(), epl=new URL(local);epl.pathname='/'+separate;
  const before=await captureScope(epl.href,separate,params.scope,params.batches);
  let result;
  try{
    result=await applyMain(local,params);
    const [main,eplAfter]=await Promise.all([captureScope(local,working,params.scope,params.batches),
      captureScope(epl.href,separate,params.scope,params.batches)]);
    assert(main.replay.every(noWork));
    assert(main.rows.every(r=>r.status==='verified'&&r.card?.id===r.playerId&&r.card.steam32===r.account&&
      r.card.steam64===String(76561197960265728n+BigInt(r.account))&&r.proofs.length>0&&r.aliases.length>0));
    assert.equal(new Set(main.rows.map(r=>r.playerId)).size,10);
    assert.deepEqual(before.rows,eplAfter.rows);
    const receipt={format:'bo3-2023-pc2-player-card-apply-v1',sourcePreviewSha256:previewSha,csvSha256:preview.csv.sha256,
      applied:result,mainReadback:main,eplScopeUnchanged:true,eplIdentityRevisionBefore:before.identityRevision,
      eplIdentityRevisionAfter:eplAfter.identityRevision,targetOutcomesRead:false,forecastingPerformed:false,sharedRegistryWrites:0};
    const json=JSON.stringify(receipt,null,2)+'\n';
    await writeFile(path,json,{flag:'wx'});
    console.log(JSON.stringify({sha256:sha(json),...result,verified:main.rows.length,identityRevision:main.identityRevision,
      repeatingWouldWrite:main.replay.some(p=>!noWork(p)),eplScopeUnchanged:true}));
  }catch(e){
    if(result)console.error('Main database transaction returned '+result.status+'; check published identity records before retrying.');
    throw e;
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [output,...more]=process.argv.slice(2);
  assert(output&&!more.length,'expected a new apply receipt filename');
  try{await run(output);}catch(e){console.error(e.code??e.message);process.exitCode=1;}
}
