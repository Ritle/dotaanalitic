import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import pg from 'pg';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/quota.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {inspectFinalLeaguePage} from './build-dl30-h2-enrollment.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {captureLeagueResponse} from './dl30-first-collection.mjs';
import {readSharedH2Reservation} from './dl30-h2-shared-membership.mjs';
import {enrolledSeries,verifyDl30ReviewTime} from './prepare-dl30-h2-enrollment.mjs';
import {sha} from './exposure-ledger-core.mjs';
import binding from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};

const root=fileURLToPath(new URL('../../',import.meta.url));
const opensAt=new Date(policy.captureEndsBefore).toISOString();
const endpoint='/leagues/'+binding.league+'/matches';
const name='dl30-h2-final-opendota-league-'+binding.league;
const format='dl30-h2-final-opendota-page-v1';
const encode=value=>Buffer.from(JSON.stringify(value));
const waiting=()=>({status:'window_open',availableAt:opensAt});

async function registryClock(db) {
  const {rows:[row]}=await db.query('SELECT clock_timestamp() AS at');
  return row.at.toISOString();
}

function inspect(page,mapIds,at) {
  const {byId}=inspectFinalLeaguePage(page,Date.parse(at));
  const missingMapIds=mapIds.filter(id=>!byId.has(id));
  return {status:missingMapIds.length?'page_incomplete':'page_ready',page,missingMapIds,observedMaps:byId.size};
}

async function replay(db,reservationSha,mapIds,at,retryIncomplete) {
  const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"'+name+'-');
  const {rows}=await db.query('SELECT sha256,body FROM research_artifacts WHERE octet_length(body)<4096 AND substring(body from 1 for $1)=$2 ORDER BY stored_at DESC,sha256',
    [prefix.length,prefix]);
  let incomplete=null;
  for (const pointer of rows) {
    assert(sha(pointer.body)===pointer.sha256,'invalid_page_pointer_hash');
    const ref=JSON.parse(pointer.body);
    assert(ref.reportFormat===format && /^[a-f0-9]{64}$/.test(ref.sha256) &&
      ref.name===name+'-'+ref.sha256+'.json','invalid_page_pointer');
    const {rows:[file]}=await db.query('SELECT body FROM research_artifacts WHERE sha256=$1',[ref.sha256]);
    assert(file && sha(file.body)===ref.sha256,'saved_page_hash_mismatch');
    const saved=JSON.parse(file.body);
    assert(saved.format===format && saved.reservationSha256===reservationSha,'unexpected_saved_page');
    const result={...inspect(saved.page,mapIds,at),replayed:true,registrySha256:ref.sha256};
    if (result.status==='page_ready') return result;
    if (!incomplete && !retryIncomplete && mapIds.every(id=>saved.requestedMapIds.includes(id))) incomplete=result;
  }
  return incomplete;
}

export async function collectInRegistry(db,membership,{fetchPage,readTime=registryClock,retryIncomplete=false}) {
  if (await readTime(db)<opensAt) return waiting();
  enrolledSeries(membership);
  const mapIds=membership.rows.flatMap(row=>row.maps?.map(m=>m.matchId)??[]).sort();
  if (!mapIds.length) return {status:'awaiting_verified_maps'};
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    // Both PCs check again after taking the same lock. Only the lock holder may dispatch.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[name]);
    const reservation=await readSharedH2Reservation(db);
    assert(reservation?.sha256===membership.reservationSha256 && reservation.storedAt===membership.registeredAt,
      'unexpected_h2_reservation');
    assert.deepEqual([...reservation.data.slots].sort(),membership.rows.map(row=>row.slot).sort(),'reservation_slots_changed');
    const at=await readTime(db);
    assert(at>=opensAt,'outside_closed_review');
    const saved=await replay(db,reservation.sha256,mapIds,at,retryIncomplete);
    if (saved) {
      await db.query('COMMIT');
      return saved;
    }

    const response=await fetchPage();
    if (response.failure || response.httpStatus!==200 || !response.body) {
      await db.query('ROLLBACK');
      return {status:'page_unavailable',reason:response.failure??'invalid_provider_response',
        httpStatus:response.httpStatus,retryAfterMs:response.retryAfterMs??null};
    }
    const fetchedAt=await readTime(db);
    assert(fetchedAt>=at,'provider_clock_regressed');
    const page={status:'captured',sequence:0,endpoint,fetchedAt,payloadSha256:sha(response.body),
      rawBody:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(response.body)};
    const result=inspect(page,mapIds,fetchedAt);
    const body=encode({format,reservationSha256:reservation.sha256,requestedMapIds:mapIds,page});
    const digest=sha(body);
    await db.query('INSERT INTO research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[digest,body]);
    const pointer=encode({format:'shared-research-report-v1',name:name+'-'+digest+'.json',reportFormat:format,sha256:digest});
    await db.query('INSERT INTO research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[sha(pointer),pointer]);
    await db.query('COMMIT');
    return {...result,replayed:false,registrySha256:digest};
  } catch(error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function materializePage({page,...summary},directory) {
  if (!page) return summary;
  const bytes=encode(page),pageSha=sha(bytes);
  await mkdir(directory,{recursive:true});
  const output=join(directory,pageSha+'.json');
  await publishArchiveBytes(output,bytes);
  return {...summary,output,sha256:pageSha,payloadSha256:page.payloadSha256};
}

export async function capturePageFiles(args) {
  assert((args.length===2 || (args.length===3 && args[2]==='--retry-incomplete')) &&
    /^[a-f0-9]{64}$/.test(args[1]),'expected_membership_path_and_sha');
  if (new Date().toISOString()<opensAt) return waiting();
  const {data:membership}=await bounded(args[0],1048576,args[1]);
  verifyDl30ReviewTime(membership,new Date().toISOString());
  assert(process.env.RESEARCH_DATABASE_URL,'research_database_url_required');
  const db=new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:60000});
  await db.connect();
  try {
    const result=await collectInRegistry(db,membership,{retryIncomplete:args.length===3,async fetchPage(){
      assert(process.env.DATABASE_URL,'quota_database_url_required');
      const app=createDatabase(process.env.DATABASE_URL);
      try {
        const budget=new PostgresProviderBudget(app,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
          daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
        return await captureLeagueResponse({endpoint,leagueId:binding.league},globalThis.fetch,AbortSignal.timeout(30000),
          async()=>await registryClock(db)>=opensAt,budget,process.env.OPENDOTA_API_KEY);
      } finally {await app.destroy();}
    }});
    return await materializePage(result,join(root,'.tools','dl30-h2-final-league'));
  } finally {await db.end();}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  capturePageFiles(process.argv.slice(2)).then(result=>{
    console.log(JSON.stringify(result));
    if (result.status!=='page_ready') process.exitCode=2;
  }).catch(error=>{
    console.error(/^[a-z0-9_]+$/.test(error.message)?error.message:'dl30_final_league_capture_failed');
    process.exitCode=1;
  });
}
