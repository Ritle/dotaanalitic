import assert from 'node:assert/strict';
import {encode,hashSchema,sha} from './registered-bo3-fixture.mjs';

// One fixed synthetic study slot across both PCs. Both pointer and payload use the existing
// append-only SHA-256 artifact store. A failed transaction publishes neither half.
const slot='s3-09/direct-elo-bo3/registered-fixture-v1';
async function transaction(db,operation) {
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[slot]);
    const value=await operation();
    await db.query('COMMIT');
    return value;
  } catch(error) {await db.query('ROLLBACK'); throw error;}
}
async function put(db,body) {
  const digest=sha(body);
  await db.query('INSERT INTO public.research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT(sha256) DO NOTHING',[digest,body]);
  return digest;
}
async function get(db,digest) {
  const {rows}=await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[hashSchema.parse(digest)]);
  assert(rows.length===1 && sha(rows[0].body)===digest,'missing or corrupt registered artifact');
  return rows[0].body;
}
const prefix=kind=>Buffer.from(slot+'/'+kind+' ');
async function pointer(db,kind) {
  const start=prefix(kind);
  const {rows}=await db.query(`SELECT sha256,body FROM public.research_artifacts
    WHERE CASE WHEN octet_length(body)=$1 THEN substring(body FROM 1 FOR $2)=$3 ELSE false END`,
    [start.length+64,start.length,start]);
  assert(rows.length<=1,'ambiguous journal pointer');
  if(!rows.length) return null;
  assert.equal(sha(rows[0].body),rows[0].sha256);
  return hashSchema.parse(rows[0].body.subarray(start.length).toString());
}
async function pointTo(db,kind,body) {
  const digest=await put(db,body);
  await put(db,Buffer.concat([prefix(kind),Buffer.from(digest)]));
  return digest;
}

export async function register(db,plan,inventory,features) {
  assert(sha(inventory)===plan.inventorySha256 && sha(features)===plan.featuresSha256);
  return transaction(db,async()=>{
    const bytes=encode(plan),planSha256=sha(bytes),existing=await pointer(db,'registration');
    if(existing) {
      assert.equal(existing,planSha256,'registration already frozen with other inputs');
      await get(db,existing);
    } else {
      await put(db,inventory); await put(db,features);
      await pointTo(db,'registration',bytes);
    }
    return {status:existing?'already_registered':'registered',planSha256};
  });
}

export async function terminal(db,expectedPlan,readLabels,calculate) {
  hashSchema.parse(expectedPlan);
  return transaction(db,async()=>{
    assert.equal(await pointer(db,'registration'),expectedPlan,'registration mismatch');
    const plan=JSON.parse(await get(db,expectedPlan));
    const labels=readLabels===null?null:await readLabels();
    if(labels!==null) assert.equal(sha(labels),plan.outcomeSha256,'outcome receipt mismatch');
    const existing=await pointer(db,'result');
    if(existing) {
      const report=JSON.parse(await get(db,existing));
      assert.equal(report.planSha256,expectedPlan);
      return {status:'replayed',reportSha256:existing,report};
    }
    assert(labels!==null,'no committed result');
    const evaluation=await calculate(plan,await get(db,plan.inventorySha256),await get(db,plan.featuresSha256),labels);
    const report={format:'registered-bo3-fixture-result-v1',planSha256:expectedPlan,plan,
      syntheticOnly:true,deployable:false,evaluation};
    await put(db,labels);
    const reportSha256=await pointTo(db,'result',encode(report));
    return {status:'committed',reportSha256,report};
  });
}
