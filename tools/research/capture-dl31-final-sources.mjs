import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,PandaScoreQuotaRepository,sql} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {capturePandaFinalPages,publishArchiveBytes,readOptionalArchive} from './capture-dl30-swiss-final-pages.mjs';
import {readScheduleBody} from './collect-series-upcoming-stages.mjs';
import {parseBindingEvidenceJson as parse} from './conditional-tournament-binding-v2.mjs';
import {id,sha} from './exposure-ledger-core.mjs';
import {readPandaFinalPages} from './review-dl30-swiss-played-maps.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';
import {Dl31ValveArchive,dl31ValveSeriesUrl} from './reconcile-dl31-first-candidates.mjs';
import {readDl31Registration,registeredDl31Slots} from './reconcile-dl31-final-slots.mjs';
import {readVerifiedDl31Report} from './verify-dl31-report.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const pandaFormat = 'dl31-panda-final-pages-v1';
const valveFormat = 'dl31-valve-series-archive-v1';
const hash = value => assert(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'dl31_source_sha_required');
const decode = bytes => parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const maxValveBytes = 16777216;

async function databaseTime(db) {
  const {rows:[row]} = await sql`SELECT conditional_real_registration_clock() AS at`.execute(db);
  return row.at.toISOString();
}

export async function readDl31FinalCaptureScope(db,receiptSha256,scheduleDir) {
  hash(receiptSha256);
  const registration = await readDl31Registration(db,receiptSha256);
  if (!registration) return {status:'registration_receipt_required'};
  const observedAt = await databaseTime(db);
  if (observedAt < proposal.window.untilExclusive) return {status:'collection_window_still_open'};
  const {evidence} = registration;
  const report = await readVerifiedDl31Report(scheduleDir,evidence.scheduleSha256);
  registeredDl31Slots(registration,report);
  return {status:'ready',receiptSha256,observedAt,window:proposal.window,stages:report.schedule.stages,
    scheduleSha256:evidence.scheduleSha256,openDotaLeagueId:id(evidence.openDotaLeagueId),
    pandaScoreEditionId:id(evidence.pandaScoreEditionId)};
}

async function captureValve(scope,directory,options) {
  const manifestPath = join(directory,'valve.json');
  const url = dl31ValveSeriesUrl(scope.openDotaLeagueId);
  async function verify(manifest,bytes) {
    assert(manifest.format===valveFormat && manifest.registrationSha256===scope.receiptSha256 &&
      manifest.url===url && manifest.status===200,'dl31_valve_archive_scope_mismatch');
    assert(new Date(manifest.fetchedAt).toISOString()===manifest.fetchedAt &&
      manifest.fetchedAt>=scope.window.untilExclusive && manifest.fetchedAt<=await options.readTime(),
    'dl31_valve_observation_clock_mismatch');
    assert(bytes.length<=maxValveBytes,'dl31_valve_body_limit');
    decode(bytes); // Reject invalid UTF-8 or ambiguous JSON before projecting native membership.
    const file = manifest.sha256+'.json';
    const result = valveMembershipSource(bytes,{...manifest,file},file);
    return {manifestPath,valveBodySha256:manifest.sha256,nodeCount:result.rows.length};
  }
  const saved = await readOptionalArchive(manifestPath);
  if (saved) {
    const manifest = Dl31ValveArchive.parse(decode(saved));
    const bytes = await readFile(join(directory,manifest.sha256+'.json'));
    return {...await verify(manifest,bytes),manifestSha256:sha(saved)};
  }
  const response = await options.fetcher(new URL(url),{redirect:'error',credentials:'omit',
    signal:AbortSignal.timeout(25000),headers:{Accept:'application/json'}});
  try {
    assert.equal(response.status,200,'dl31_valve_http_'+response.status);
    const bytes = await readScheduleBody(response,{label:'Valve league archive',limit:maxValveBytes});
    const manifest = {format:valveFormat,registrationSha256:scope.receiptSha256,url,
      fetchedAt:await options.readTime(),status:200,sha256:sha(bytes)};
    const verified = await verify(manifest,bytes);
    const json = Buffer.from(JSON.stringify(manifest,null,2)+'\n');
    await publishArchiveBytes(join(directory,manifest.sha256+'.json'),bytes);
    await publishArchiveBytes(manifestPath,json);
    return {...verified,manifestSha256:sha(json)};
  } finally { await response.body?.cancel().catch(()=>undefined); }
}

export async function captureDl31FinalSources(receiptSha256,scheduleDir,directory,options) {
  hash(receiptSha256);
  const scope = await options.readScope(receiptSha256,scheduleDir);
  if (scope.status !== 'ready') return {status:scope.status,evaluationAllowed:false};
  assert.equal(scope.receiptSha256,receiptSha256,'dl31_final_scope_receipt_mismatch');
  if (scope.observedAt < scope.window.untilExclusive) return {status:'collection_window_still_open',evaluationAllowed:false};
  const panda = await capturePandaFinalPages(scope,directory,options,{
    format:pandaFormat,scopeBinding:{scheduleSha256:scope.scheduleSha256,openDotaLeagueId:scope.openDotaLeagueId,
      pandaScoreEditionId:scope.pandaScoreEditionId},
    async verify(manifest,loadBody) {
      assert(manifest.format===pandaFormat && manifest.receiptSha256===receiptSha256 &&
        Array.isArray(manifest.pages),'dl31_final_pages_manifest_mismatch');
      const current = {...scope,observedAt:await options.readTime()};
      const {checkedStages} = await readPandaFinalPages(current,manifest.pages,loadBody);
      return {checkedStages,missingStages:scope.stages.filter(stage=>!checkedStages.includes(stage.id))};
    }
  });
  const valve = await captureValve(scope,directory,options);
  return {status:'dl31_final_sources_verified',receiptSha256,panda,valve,evaluationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  let db;
  try {
    const [receipt,scheduleDir,directory,...extra] = process.argv.slice(2);
    assert(receipt && scheduleDir && directory && !extra.length && process.env.DATABASE_URL,
      'dl31_final_capture_arguments_required');
    db = createDatabase(process.env.DATABASE_URL);
    const result = await captureDl31FinalSources(receipt,scheduleDir,resolve(directory),{
      readScope:(digest,path)=>readDl31FinalCaptureScope(db,digest,path),
      readTime:()=>databaseTime(db),fetcher:globalThis.fetch,apiToken:process.env.PANDASCORE_API_TOKEN,
      budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db))
    });
    console.log(JSON.stringify(result,null,2));
    if (result.status !== 'dl31_final_sources_verified') process.exitCode = 2;
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'final_capture_blocked',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'invalid_final_capture'}));
    process.exitCode = 1;
  } finally { await db?.destroy(); }
}
