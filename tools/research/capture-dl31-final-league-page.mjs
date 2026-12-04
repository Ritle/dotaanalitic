import assert from 'node:assert/strict';
import {lstat,mkdir,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {EvaluationDiscoveryRowsSchema} from '../../packages/contracts/dist/index.js';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/quota.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {archiveLimits} from './conditional-blob-archive.mjs';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {captureLeagueResponse} from './dl30-first-collection.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {checkDl31DetailRegistration,readDl31DetailScope} from './capture-dl31-map-details.mjs';
import {readDl31FirstArchive} from './verify-dl31-first-archive.mjs';
import {readDl31SchedulePolicy} from './check-dl31-catalogs.mjs';
import {readDl31Registration} from './reconcile-dl31-final-slots.mjs';
import {sha} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};
import policy from './player-hero-conditional-future-policy.json' with {type:'json'};

const root=fileURLToPath(new URL('../../',import.meta.url));
const serialize=value=>Buffer.from(JSON.stringify(value)+'\n');
const time=z.iso.datetime({precision:3}),hash=z.string().regex(/^[a-f0-9]{64}$/);
const attemptSchema=z.object({registrationSha256:hash,reportSha256:hash,firstArchiveSha256:hash,
  endpoint:z.string(),reservedAt:time}).strict();
const receiptSchema=z.object({format:z.literal('dl31-final-league-page-v1'),attempt:attemptSchema,
  observedAt:time,httpStatus:z.number().int().min(100).max(599).nullable(),failure:z.string().regex(/^[a-z0-9_]+$/).nullable(),
  bodySha256:hash.nullable(),base64:z.string().nullable()}).strict();
const archiveLimit=Math.ceil(archiveLimits.bodyBytes/3)*4+16384;
const inWindow=at=>at>=proposal.window.untilExclusive && at<proposal.window.assessmentAt;

function checkScope(scope,first) {
  assert(first.archiveSha256===scope.sourceSha256.firstArchive && first.registrationSha256===scope.receiptSha256 &&
    first.leagueId===scope.leagueId,'dl31_final_league_first_scope_mismatch');
  return {registrationSha256:scope.receiptSha256,reportSha256:scope.reportSha256,
    firstArchiveSha256:first.archiveSha256,endpoint:'/leagues/'+scope.leagueId+'/matches'};
}

function inspect(scope,first,raw) {
  const receipt=receiptSchema.parse(raw), {reservedAt,...binding}=receipt.attempt;
  assert.deepEqual(binding,checkScope(scope,first),'dl31_final_league_binding_mismatch');
  assert(inWindow(reservedAt) && reservedAt>=first.observedAt && receipt.observedAt>=reservedAt,'dl31_final_league_clock_mismatch');
  const bytes=receipt.base64===null?null:Buffer.from(receipt.base64,'base64');
  assert(bytes===null?receipt.bodySha256===null:bytes.length<=archiveLimits.bodyBytes &&
    bytes.toString('base64')===receipt.base64 && sha(bytes)===receipt.bodySha256,'dl31_final_league_bytes_mismatch');
  if (receipt.failure) return {status:'final_league_request_failed',reason:receipt.failure,httpStatus:receipt.httpStatus};
  assert(bytes && receipt.httpStatus===200 && inWindow(receipt.observedAt),'dl31_final_league_response_invalid');
  const rawBody=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  const rows=EvaluationDiscoveryRowsSchema.parse(parseBindingEvidenceJson(rawBody));
  const ids=new Set(rows.map(r=>r.match_id));
  assert(ids.size===rows.length && rows.every(r=>(r.leagueid===null || r.leagueid===scope.leagueId) &&
    (r.start_time===null || r.start_time*1000<=Date.parse(receipt.observedAt))),'dl31_final_league_rows_invalid');
  const observed=new Set([...first.maps.map(m=>m.matchId),...ids]);
  const missingMapIds=scope.playedMapIds.filter(id=>!observed.has(id));
  return {status:missingMapIds.length?'final_league_page_incomplete':'final_league_page_saved',missingMapIds,
    page:{sequence:1,status:'captured',endpoint:binding.endpoint,fetchedAt:receipt.observedAt,payloadSha256:receipt.bodySha256,rawBody}};
}

async function optional(path,limit) {
  try {return await bounded(path,limit);}
  catch(error){if(error.code!=='ENOENT')throw error;return null;}
}

export async function readDl31FinalLeaguePage(scope,first,file,sha256) {
  hash.parse(sha256);
  const saved=await bounded(file,archiveLimit,sha256);
  return inspect(scope,first,saved.data);
}

export async function captureDl31FinalLeaguePage(scope,first,directory,options) {
  const binding=checkScope(scope,first);
  const registration=await options.readRegistration(scope.receiptSha256);
  if (!registration) return {status:'registration_receipt_required'};
  checkDl31DetailRegistration(scope,registration,options);
  const original=await options.readFirstResponse(scope.receiptSha256,first.operationId);
  assert(original && original.bodySha256===first.bodySha256 && original.observedAt===first.observedAt,
    'dl31_final_league_first_response_mismatch');
  const reservationFile=join(directory,'attempt.json'),file=join(directory,'archive.json');
  const entry=await lstat(directory).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
  assert(!entry || entry.isDirectory(),'dl31_final_league_private_directory_required');
  const saved=await optional(file,archiveLimit);
  const reservation=await optional(reservationFile,4096);
  if (saved) {
    assert.deepEqual(saved.data.attempt,reservation?.data,'dl31_final_league_reservation_mismatch');
    const result=inspect(scope,first,saved.data);
    return {...result,archiveSha256:sha(saved.bytes),replayed:true};
  }
  if (reservation) {
    const {reservedAt,...previous}=attemptSchema.parse(reservation.data);
    assert.deepEqual(previous,binding,'dl31_final_league_reservation_mismatch');
    assert(inWindow(reservedAt),'dl31_final_league_clock_mismatch');
    return {status:'final_league_attempt_outcome_unknown'};
  }
  const now=await options.readTime();
  if (!inWindow(now)) return {status:now<proposal.window.untilExclusive?'collection_window_still_open':'collection_window_closed'};
  assert(policy.budget.maxAttemptsPerRequestKey>=2,'dl31_final_league_request_budget_exhausted');
  await mkdir(directory,{recursive:true,mode:0o700});
  let attempt;
  const response=await captureLeagueResponse({endpoint:binding.endpoint,leagueId:scope.leagueId},options.fetcher,
    options.signal??new AbortController().signal,async()=>{
      const reservedAt=await options.readTime();
      if (!inWindow(reservedAt) || reservedAt<first.observedAt) return false;
      const row={...binding,reservedAt};
      await writeFile(reservationFile,serialize(row),{flag:'wx',flush:true,mode:0o600});
      attempt=row;
      return true;
    },options.budget,options.apiKey);
  if (!attempt) return {status:'final_league_not_dispatched',reason:response.failure,retryAfterMs:response.retryAfterMs??null};
  const observedAt=await options.readTime(),body=response.body;
  const receipt={format:'dl31-final-league-page-v1',attempt,observedAt,httpStatus:response.httpStatus,
    failure:response.failure??(inWindow(observedAt)?null:'collection_window_closed'),
    bodySha256:body===null?null:sha(body),base64:body===null?null:body.toString('base64')};
  if (!receipt.failure) {
    try {inspect(scope,first,receipt);}
    catch {receipt.failure='final_league_payload_invalid';}
  }
  const data=serialize(receipt);
  await publishArchiveBytes(file,data);
  return {...inspect(scope,first,receipt),archiveSha256:sha(data),replayed:false};
}

async function main() {
  const [mode,reportPath,reportSha,firstDir,expectedSha,...extra]=process.argv.slice(2);
  assert(reportPath && firstDir && !extra.length && ((mode==='capture' && !expectedSha) ||
    (mode==='verify' && expectedSha)),'dl31_final_league_arguments_required');
  const scope=await readDl31DetailScope(resolve(reportPath),reportSha);
  const first=await readDl31FirstArchive(resolve(firstDir),scope.sourceSha256.firstArchive);
  const directory=join(await realpath(join(root,'.tools')),'dl31-final-league-'+scope.receiptSha256);
  const file=join(directory,'archive.json');
  let result;
  if (mode==='verify') result={...await readDl31FinalLeaguePage(scope,first,file,expectedSha),archiveSha256:expectedSha,replayed:true};
  else {
    assert(process.env.DATABASE_URL,'dl31_final_league_database_required');
    const db=createDatabase(process.env.DATABASE_URL);
    try {
      const pins=await readDl31SchedulePolicy();
      result=await db.transaction().execute(async tx=>{
        const {rows:[lock]}=await sql`SELECT pg_try_advisory_xact_lock(hashtextextended('dl31_map_details',0)) AS held`.execute(tx);
        assert(lock.held,'dl31_opendota_capture_already_running');
        const limits={rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
          daily:Math.min(Number(process.env.OPENDOTA_DAILY_BUDGET??2000),policy.budget.maxHttpAttemptsPerUtcDay),
          monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)};
        return captureDl31FinalLeaguePage(scope,first,directory,{...pins,apiKey:process.env.OPENDOTA_API_KEY,
          budget:new PostgresProviderBudget(db,limits),fetcher:globalThis.fetch,
          readRegistration:digest=>readDl31Registration(tx,digest),
          async readFirstResponse(digest,operationId) {
            const {rows:[row]}=await sql`SELECT a.body_sha256,a.observed_at FROM dl31_first_requests q
              JOIN dl31_first_responses a USING(operation_id)
              WHERE q.registration_sha256=${digest} AND q.operation_id=${operationId}::uuid
              AND a.http_status BETWEEN 200 AND 299 AND a.result_code IS NULL`.execute(tx);
            return row && {bodySha256:row.body_sha256,observedAt:row.observed_at.toISOString()};
          },
          async readTime(){
            const {rows:[clock]}=await sql`SELECT conditional_real_registration_clock() AS at`.execute(tx);
            return clock.at.toISOString();
          }});
      });
    } finally {await db.destroy();}
  }
  const {page,...summary}=result;
  console.log(JSON.stringify({...summary,file,bodySha256:page?.payloadSha256??null,evaluationAllowed:false},null,2));
  if (result.status!=='final_league_page_saved') process.exitCode=2;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main().catch(error=>{
    const code=error?.message;
    console.error(JSON.stringify({status:'final_league_capture_blocked',
      reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)?code:'invalid_final_league_capture'}));
    process.exitCode=1;
  });
}
