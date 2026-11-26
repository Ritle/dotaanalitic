import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import pg from 'pg';
import {hash,captureMapResults} from './bo3-v2-map-receipts.mjs';
import {evaluate} from './bo3-v2-results.mjs';
import {sharedExposure,exposureSnapshot,fromKeys} from './shared-exposure.mjs';
import {frozenSpec} from './direct-elo-bo3-assessment.mjs';

const slot='s3-09/registered-historical-bo3-v2-primary-2023';
const [action,dir]=process.argv.slice(2);
assert(['register','evaluate','replay'].includes(action)&&dir);
const url=process.env.RESEARCH_DATABASE_URL;assert(url);
const db=new pg.Client({connectionString:url,connectionTimeoutMillis:10000,statement_timeout:30000});
const encode=x=>Buffer.from(JSON.stringify(x)+'\n');
async function store(bytes){
  const sha=hash(bytes);
  await db.query('INSERT INTO research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[sha,bytes]);
  return sha;
}
async function get(sha){
  const {rows}=await db.query('SELECT body FROM research_artifacts WHERE sha256=$1',[sha]);
  assert(rows.length===1 && hash(rows[0].body)===sha,'artifact integrity');return rows[0].body;
}
async function pointer(kind){
  const prefix=Buffer.from(slot+'/'+kind+' ');
  const {rows}=await db.query('SELECT body,sha256 FROM research_artifacts WHERE CASE WHEN octet_length(body)=$1 THEN substring(body FROM 1 FOR $2)=$3 ELSE false END',[prefix.length+64,prefix.length,prefix]);
  assert(rows.length<=1,'ambiguous pointer');
  if(!rows.length)return null;
  assert.equal(hash(rows[0].body),rows[0].sha256);
  const sha=rows[0].body.subarray(prefix.length).toString();assert(/^[0-9a-f]{64}$/.test(sha));return sha;
}
async function point(kind,bytes){
  const digest=await store(bytes),prior=await pointer(kind);
  if(prior)assert.equal(prior,digest,'study already frozen');
  else await store(Buffer.from(slot+'/'+kind+' '+digest));
  return digest;
}
const spec=await frozenSpec();
const files=['pnpm-lock.yaml','docs/evidence/s3-09-direct-elo-bo3-spec.json','tools/research/bo3-historical-v2-policy.json',
  ...['bo3-v2-inventory','bo3-v2-features','bo3-v2-map-receipts','bo3-v2-gate','bo3-v2-results','run-bo3-v2',
    'direct-elo-bo3-assessment','review-earlier-bo3-history','review-bo3-dpc-history','review-bo3-remaining-metadata','review-bo3-2020-calendar'].map(n=>'tools/research/'+n+'.mjs'),
  'packages/prediction/dist/v1-candidate.js','packages/prediction/dist/v1-features.js','packages/prediction/dist/series/candidate.js',
  'packages/analytics/dist/forecast-metrics.js',...spec.sources.map(s=>s.path)];
const executable=Object.fromEntries(await Promise.all(files.map(async p=>[p,hash(await readFile(p))])));
const policy=JSON.parse(await readFile('tools/research/bo3-historical-v2-policy.json'));
async function local(name,bytes){
  const path=dir+'/s3-09-bo3-v2-'+name+'.json';
  try{await writeFile(path,bytes,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;assert.equal(hash(await readFile(path)),hash(bytes));}
}
async function ensureExposure(features){
  const current=await sharedExposure(url);
  assert.deepEqual(current.revisions,features.registryRevisions,'shared exposure changed; audit before opening outcomes');
}
await db.connect();
try{
  await db.query('BEGIN');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[slot]);
  if(action==='register'){
    const inv=await readFile(dir+'/bo3-v2-inventory.json'),f=await readFile(dir+'/bo3-v2-features.json');
    const features=JSON.parse(f),rs=features.rows.filter(r=>r.status==='ready');
    assert.equal(features.inventorySha256,hash(inv));assert.equal(new Set(rs.map(r=>r.seriesId)).size,rs.length);
    const allMaps=rs.flatMap(r=>r.mapIds);assert.equal(new Set(allMaps).size,allMaps.length);
    assert.deepEqual([...new Set(features.rows.map(r=>r.editionId))],policy.primaryEditions);
    assert(rs.every(r=>r.counts.length===10 && r.counts.every(n=>n>=5) && Number.isFinite(r.difference)));
    assert(rs.length>=100 && rs.length/features.coverage.eligible>=0.8);
    await ensureExposure(features);
    const plan={format:'bo3-historical-v2-registration',slot,node:process.version,executable,coverage:features.coverage,
      inventorySha256:await store(inv),featuresSha256:await store(f),policy,specSha256:policy.specSha256};
    const bytes=encode(plan);console.log('registration',await point('registration',bytes));await local('registration',bytes);
  }else{
    const planSha256=await pointer('registration');assert(planSha256,'register first');
    const plan=JSON.parse(await get(planSha256));assert.deepEqual(plan.executable,executable);assert.deepEqual(plan.policy,policy);
    const features=JSON.parse(await get(plan.featuresSha256));assert.equal(features.inventorySha256,plan.inventorySha256);
    const original=await readFile(dir+'/s3-09-bo3-earlier-elo-input.json');
    assert.equal(hash(original),features.sourceHashes['s3-09-bo3-earlier-elo-input.json']);
    const slots=Object.groupBy(JSON.parse(original).accounts.rows,r=>r.match_id);
    const existing=await pointer('result');
    let receipt;
    if(existing){receipt=JSON.parse(await get(JSON.parse(await get(existing)).receiptSha256));}
    else{
      assert.equal(action,'evaluate');await ensureExposure(features);
      receipt=await captureMapResults(features.rows.filter(r=>r.status==='ready').flatMap(r=>r.mapIds),dir+'/bo3-v2-target-receipts');
    }
    const receiptSha256=await store(encode(receipt)),evaluation=await evaluate(features,receipt.rows,slots);
    const report={format:'bo3-historical-v2-result',planSha256,receiptSha256,deployable:false,activationAllowed:false,evaluation};
    const bytes=encode(report),result=await point('result',bytes);
    const touched=features.rows.filter(r=>r.status==='ready'||['PRIOR_EXPOSURE','IMPLIED_BY_KNOWN_BRACKET'].includes(r.reason));
    const priorMaps=Object.groupBy(JSON.parse(original).metadata.rows,m=>m.series_id);
    const mapIds=touched.flatMap(r=>r.mapIds??(priorMaps[r.seriesId]??[]).map(m=>m.match_id));
    const keys=touched.flatMap(r=>[JSON.stringify(['pandascore',r.meetingId]),...(r.seriesId?[JSON.stringify(['opendota',r.seriesId])]:[])]);
    const snapshot=await exposureSnapshot('series-review',{historicalV2:result},fromKeys(mapIds,keys));
    await db.query('INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES($1,$2) ON CONFLICT DO NOTHING',[hash(snapshot),snapshot]);
    await local('result',bytes);console.log({result,status:evaluation.gate.status,scored:evaluation.gate.scored,reasons:evaluation.gate.reasons,exposure:hash(snapshot)});
  }
  await db.query('COMMIT');
}catch(e){await db.query('ROLLBACK');throw e;}finally{await db.end();}
