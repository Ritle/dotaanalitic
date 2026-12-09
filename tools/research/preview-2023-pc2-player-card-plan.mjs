import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,IdentityProvisioner,normalizeReviewedAccounts,sql} from '../../packages/db/dist/index.js';
import {pinned,sha} from './research-inputs.mjs';

const csvPath='docs/bo3-steam-id-review-2023.csv';
const parent=['docs/evidence/s3-09-bo3-2023-player-card-plan.json','4246669daca034c306769fbc7514a5808b6ecf543f80a4afe412f5c56dc551cc'];
const databases=['dota_analytics_current','pc2_epl_playin_bo3'];

export function readConfirmedRows(text){
  const [header,...lines]=text.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  assert.equal(header,'steam32;nick','unexpected CSV header');
  const accounts=new Map();
  for(const line of lines){
    const row=line.split(';').map(x=>x.trim());
    assert(row.length===2&&/^[1-9]\d{0,9}$/.test(row[0])&&BigInt(row[0])<=4294967295n&&row[1],
      'missing or malformed owner response');
    assert(!accounts.has(row[0]),'repeated Steam32 in CSV');
    accounts.set(row[0],row[1]);
  }
  assert(accounts.size>0,'empty CSV');
  return accounts;
}

export function matchEvidence(confirmed,plans){
  const batches=plans.map(({batch})=>normalizeReviewedAccounts(batch));
  const evidence=new Map();
  for(const batch of batches){
    for(const {accountId,alias} of batch.accounts){
      assert(!evidence.has(accountId),'repeated Steam32 in inherited plan');
      evidence.set(accountId,alias);
    }
  }
  assert.equal(evidence.size,confirmed.size,'CSV and prior plan differ in scope');
  for(const [id,nick] of confirmed)assert.equal(evidence.get(id),nick,'CSV and prior plan disagree for '+id);
  return batches;
}

async function preview(uri,expected,batches){
  const db=createDatabase(uri);
  try{
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows:[at]}=await sql`SELECT current_database() AS database, transaction_timestamp() AS "observedAt",
        current_setting('transaction_read_only') AS readonly,
        (SELECT revision::text FROM identity_registry_state WHERE singleton) AS "identityRevision"`.execute(tx);
      assert.equal(at.database,expected);
      assert.equal(at.readonly,'on');
      const provisioner=new IdentityProvisioner(tx);
      const plans=[];
      for(const batch of batches){
        const plan=await provisioner.preview(batch);
        assert.equal(plan.identityRevision,at.identityRevision,'mixed identity snapshots');
        plans.push({batch,plan});
      }
      const rows=plans.flatMap(({plan})=>plan.rows);
      const blocked=rows.filter(r=>r.reasons.length>0);
      return {database:expected,observedAt:at.observedAt.toISOString(),identityRevision:at.identityRevision,
        readOnly:true,status:blocked.length?'blocked':plans.every(x=>x.plan.status==='already_applied')?'already_applied':'ready',
        summary:{playersToCreate:plans.reduce((n,x)=>n+x.plan.plannedPlayers,0),accountProofsToAdd:plans.reduce((n,x)=>n+x.plan.plannedAccountProofs,0),
          aliasesToAdd:plans.reduce((n,x)=>n+x.plan.plannedAliases,0),accounts:rows.length,blocked:blocked.map(r=>({accountId:r.accountId,reasons:r.reasons}))},
        plans};
    });
  }finally{await db.destroy();}
}
async function run(output){
  const [bytes,old]=await Promise.all([readFile(csvPath),pinned(...parent)]);
  assert.equal(old.format,'bo3-2023-player-card-plan-v1');
  const confirmed=readConfirmedRows(bytes.toString('utf8'));
  assert.equal(confirmed.size,10,'expected the ten owner-reviewed rows');
  const batches=matchEvidence(confirmed,old.plans);
  const local=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(local.hostname)&&local.pathname==='/'+databases[0]&&
    !local.searchParams.has('host')&&!local.searchParams.has('options'),'unexpected local PostgreSQL connection');
  const sources={};
  for(const name of databases){
    const url=new URL(local);url.pathname='/'+name;
    sources[name]=await preview(url.href,name,batches);
  }
  const report={format:'bo3-2023-pc2-player-card-preview-v1',csv:{path:csvPath,sha256:sha(bytes)},
    priorPlan:{path:parent[0],sha256:parent[1]},accounts:[...confirmed].map(([steam32,nick])=>({steam32,nick})),
    sources,databaseWrites:0,registrationPerformed:false,targetOutcomesRead:false};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),sources:Object.fromEntries(Object.entries(sources).map(([k,v])=>[k,
    {status:v.status,identityRevision:v.identityRevision,summary:v.summary}]))}));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [output,...more]=process.argv.slice(2);
  assert(output&&!more.length,'expected a new preview filename');
  try{await run(output);}catch(e){console.error(e.code??e.message);process.exitCode=1;}
}
