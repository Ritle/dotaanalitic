import assert from 'node:assert/strict';
import {stat,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {createDatabase,IdentityProvisioner,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {pinned,readSnapshot,sha} from './research-inputs.mjs';

const DIR='.tools/epl-monitor-preparation/';
const mainDb='dota_analytics_current', otherDb='pc2_epl_playin_bo3';
export const trialDatabase='pc2_kuala_elo_identity_trial_20261210';
const inputs={
  identities:[DIR+'kuala-20261210-background-identities.json','95fa0dec203d8b3219ce89cb54e4ee88b8f3eb4d3dbd1768d0d44ca1fa413f2c'],
  metadata:[DIR+'kuala-20261210-15689-opendota.json','aa36d43f7876a5b223975846f182507bbf79f9963b13690699fe86b850963ed0'],
  priorDraft:[DIR+'kuala-20261210-background-elo-draft.json','73a7aa5e06916f594df2efab44b8f335d11b8358869e146e0d5dd1acf60a337b'],
  profiles:[DIR+'kuala-20261210-qualifier-reviewed-profiles.json','be32a95e683f5923ed71abacc86408021a3f18a02d57736e933d0f7335ab7d4e']
};
const expected=new Map([['102644565','iceice'],['140613225','Cty']]);
const sort=v=>[...v].sort();
function connection(base,name){const url=new URL(base);url.pathname='/'+name;return url.href;}
function local(){
  const url=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.pathname==='/'+mainDb&&
    !url.searchParams.has('host')&&!url.searchParams.has('options'),'unexpected local PostgreSQL connection');
  return url.href;
}

function reviews(profiles,metadata){
  const archiveUrl='https://stats.ru.spectral.gg/lrg2/?league=dpc_2023_s3_all_both_div&mod=teams-profiles-team9080405-roster';
  const archive=profiles.archive;
  assert.equal(archive.url,archiveUrl); assert.equal(archive.matches.length,expected.size);
  assert.deepEqual(sort(profiles.profiles.map(p=>p.accountId)),sort(expected.keys()));
  assert.deepEqual(sort(archive.matches.map(p=>p.account)),sort(expected.keys()));
  return profiles.profiles.map(p=>{
    const alias=expected.get(p.accountId);
    assert.equal(p.name?.toLowerCase(),alias.toLowerCase(),'profile and confirmed alias differ');
    assert(archive.matches.some(x=>x.account===p.accountId&&x.alias===alias&&x.matched===true),'missing historical roster evidence');
    const map=metadata.rows.find(m=>m.series_id==='801660'&&m.slots.filter(s=>s.account_id===p.accountId).length===1);
    assert(map,'missing reviewed map slot');
    const reviewedAt=[p.fetchedAt,archive.fetchedAt].sort().at(-1);
    return {schemaVersion:1,policyVersion:'reviewed-current-profile-v1',reviewedAt,
      source:{reportSha256:inputs.profiles[1],payloadSha256:p.payloadSha256,url:p.url,knownAt:p.fetchedAt,fetchedAt:p.fetchedAt},
      tournamentAlias:{accountId:p.accountId,matchId:map.match_id,name:alias,sourceUrl:archiveUrl,
        reportSha256:inputs.profiles[1],replaySha256:inputs.metadata[1],reviewedAt},
      accounts:[{accountId:p.accountId,steam64:p.steam64,alias}]};
  });
}

async function currentScope(base,name,scope){
  return readSnapshot(connection(base,name),async c=>{
    const {rows:[t]}=await c.query(`SELECT revision::text,
     (SELECT count(*)::int FROM players WHERE opendota_account_id::text=ANY($1) OR steam64_id=ANY($2)) AS "selectedPlayerRows",
     (SELECT count(*)::int FROM player_account_evidence WHERE external_account_id=ANY($1)) AS "selectedProofs",
     (SELECT count(*)::int FROM player_alias_history a JOIN players p ON p.id=a.player_id
       WHERE p.opendota_account_id::text=ANY($1) OR p.steam64_id=ANY($2)) AS "selectedAliasRows",
     (SELECT count(*)::int FROM match_players WHERE match_id::text=ANY($3)) AS "backgroundMapPlayerRows",
     (SELECT count(*)::int FROM matches WHERE id::text=ANY($3)) AS "backgroundMapRows"
     FROM identity_registry_state WHERE singleton`,[[...expected.keys()],
      [...expected.keys()].map(x=>String(76561197960265728n+BigInt(x))),scope]);
    return t;
  },{connectionTimeoutMillis:10000,statement_timeout:20000});
}

async function clone(base){
  const admin=new pg.Client({connectionString:connection(base,'postgres'),connectionTimeoutMillis:10000,statement_timeout:30000});
  await admin.connect();
  try{
    const {rowCount}=await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[trialDatabase]);
    assert.equal(rowCount,0,'trial already exists, not replacing it');
    const {rows:[head]}=await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1",[mainDb]);
    assert.equal(head.n,0,'source database currently in use, create a fresh dump-based clone instead');
    assert(trialDatabase.startsWith('pc2_kuala_')&&trialDatabase!==mainDb&&trialDatabase!==otherDb);
    await admin.query('CREATE DATABASE '+trialDatabase+' WITH TEMPLATE '+mainDb);
  }finally{await admin.end();}
}

function verifyUnchangedIdentities(before,after,scope){
  for(const id of scope.filter(a=>!expected.has(a))) {
    const old=before.find(a=>a.account===id), row=after.find(a=>a.account===id);
    assert(old&&row&&old.status==='verified'&&row.status==='verified'&&old.playerId===row.playerId&&
      JSON.stringify(sort(old.observationIds))===JSON.stringify(sort(row.observationIds)),'unrelated verified identity differs in trial');
  }
  for(const id of expected.keys()){
    const old=before.find(a=>a.account===id), row=after.find(a=>a.account===id);
    assert(old?.status==='unknown'&&row?.status==='verified'&&row.observationIds.some(x=>x.startsWith('proof:')));
  }
}

async function run(path){
  const D=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  const batches=reviews(D.profiles,D.metadata);
  const scope=D.identities.scope, mapIds=D.priorDraft.verifiedBackground.map(x=>x.matchId);
  assert(scope.length===15&&mapIds.length===7&&D.identities.inputSha256===inputs.metadata[1]);
  assert.deepEqual(sort(D.priorDraft.series.flatMap(s=>s.unknownAccounts)),sort(expected.keys()));
  const uri=local(), base=await currentScope(uri,mainDb,mapIds), epl=await currentScope(uri,otherDb,mapIds);
  assert([base,epl].every(x=>x.selectedPlayerRows===0&&x.selectedProofs===0&&x.selectedAliasRows===0));
  try{await stat(path);throw Error('Trial receipt already exists');}catch(e){if(e.code!=='ENOENT')throw e;}
  await clone(uri);
  const isolatedBase=await currentScope(uri,trialDatabase,mapIds);
  assert.deepEqual(isolatedBase,base,'clone does not match local source scope');
  const db=createDatabase(connection(uri,trialDatabase));
  let published;
  try{
    published=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      const {rows:[dbInfo]}=await sql`SELECT current_database() AS database`.execute(tx);
      assert.equal(dbInfo.database,trialDatabase);
      const applied=[];
      for(const batch of batches){
        const service=new IdentityProvisioner(tx);
        const plan=await service.preview(batch);
        assert.equal(plan.status,'ready');
        assert.equal(plan.plannedPlayers,1);
        assert.equal(plan.plannedAccountProofs,1);
        const result=await service.apply(batch,plan.fingerprint);
        assert(result.playersCreated===1&&result.accountProofsAdded===1&&result.aliasesAdded===1);
        const refreshed=await service.preview(batch);
        const repeat=await service.apply(batch,refreshed.fingerprint);
        assert(repeat.status==='already_applied'&&repeat.playersCreated===0&&repeat.accountProofsAdded===0&&repeat.aliasesAdded===0);
        applied.push({account:batch.accounts[0].accountId,alias:batch.accounts[0].alias,plan:plan.fingerprint,
          playerId:result.planAfter.rows[0].playerId,playersCreated:1,proofsAdded:1,aliasesAdded:1,idempotent:true});
      }
      const evidence=Map.groupBy(await readAccountEvidence(tx,scope),r=>r.externalAccountId);
      const rows=scope.map(account=>{
        const res=resolveIdentity(evidence.get(account)??[],account,null);
        return {account,playerId:res.playerId,status:res.status,observationIds:res.observationIds};
      });
      verifyUnchangedIdentities(D.identities.sources[mainDb].rows,rows,scope);
      const candidates=rows.map(({playerId})=>playerId);
      assert.equal(new Set(candidates).size,candidates.length);
      const {rows:[clock]}=await sql`SELECT clock_timestamp() AS "observedAt"`.execute(tx);
      return {applied,rows,observedAt:clock.observedAt.toISOString()};
    });
  }finally{await db.destroy();}
  const localAfter=await currentScope(uri,mainDb,mapIds),eplAfter=await currentScope(uri,otherDb,mapIds);
  assert.deepEqual(localAfter,base,'working identity scope changed');
  assert.deepEqual(eplAfter,epl,'working EPL identity scope changed');
  const trial=await currentScope(uri,trialDatabase,mapIds);
  assert(trial.selectedPlayerRows===2&&trial.selectedProofs===2&&trial.selectedAliasRows===2&&
    trial.backgroundMapRows===base.backgroundMapRows&&trial.backgroundMapPlayerRows===base.backgroundMapPlayerRows);
  const artifact={format:'bo3-kuala-isolated-identity-trial-v1',database:trialDatabase,sourceDatabase:mainDb,
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,digest]])=>[k,digest])),
    observedAt:published.observedAt,approvedAccounts:[...expected.keys()],applied:published.applied,rows:published.rows,
    sourceScopeUnchanged:true,eplScopeUnchanged:true,before:{source:base,epl,trial:isolatedBase},after:{source:localAfter,epl:eplAfter,trial},
    targetOutcomesRead:false,workingDatabaseWrites:0,activationAllowed:false};
  const json=JSON.stringify(artifact,null,2)+'\n';
  await writeFile(path,json,{flag:'wx'});
  console.log(JSON.stringify({database:trialDatabase,sha256:sha(json),rows:artifact.rows.length,
    applied:artifact.applied.map(a=>[a.account,a.alias,a.playerId]),workingDatabaseWrites:0}));
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'Expected a new local trial receipt destination');
  try{await run(out);}catch(e){console.error(e.code??e.message);process.exitCode=1;}
}
