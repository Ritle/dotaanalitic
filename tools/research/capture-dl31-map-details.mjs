import assert from 'node:assert/strict';
import {lstat,mkdir,readdir,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {OpenDotaClient,OpenDotaError,PostgresProviderBudget,completedObservation,matchEventAt}
  from '../../packages/ingestion/dist/index.js';
import {MatchSchema} from '../../packages/ingestion/dist/opendota/schemas.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {readDl31SchedulePolicy} from './check-dl31-catalogs.mjs';
import {parseBindingEvidenceJson as parse} from './conditional-tournament-binding-v2.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {prepareDl31EvaluationScope} from './prepare-dl31-evaluation-scope.mjs';
import {readDl31Registration} from './reconcile-dl31-final-slots.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};
import policy from './player-hero-conditional-future-policy.json' with {type:'json'};

const root = fileURLToPath(new URL('../../',import.meta.url));
const budget = policy.budget;
const bodyLimit = 8*1024*1024;
const receiptLimit = 2*bodyLimit+65536;
const bytes = value => Buffer.from(JSON.stringify(value,null,2)+'\n');
const requireSha = value => assert(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'dl31_details_sha_required');
const isTime = value => typeof value==='string' && Number.isFinite(Date.parse(value)) &&
  value===new Date(value).toISOString();
const inCollectionWindow = at => isTime(at) && at>=proposal.window.untilExclusive && at<proposal.window.assessmentAt;
const MatchScope = MatchSchema.pick({
  match_id:true,leagueid:true,series_id:true,start_time:true,duration:true,radiant_win:true
});

async function optional(path,limit) {
  try { return await bounded(path,limit); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function readDl31DetailScope(reportPath,reportSha) {
  requireSha(reportSha);
  const {bytes:raw} = await bounded(reportPath,8388608,reportSha);
  return prepareDl31EvaluationScope(parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)),reportSha);
}

export function checkDl31DetailRegistration(scope,registration,{policySha256,proposalSha256}) {
  const {evidence} = registration;
  assert(registration.receiptSha256===scope.receiptSha256 && evidence.format==='dl31-owner-review-v2' &&
    evidence.openDotaLeagueId===scope.leagueId && evidence.scheduleSha256===scope.sourceSha256.schedule &&
    evidence.exclusionUnionSha256===scope.exposure.registeredSha256 &&
    evidence.manifest.policySha256===policySha256 && evidence.manifest.proposalSha256===proposalSha256,
  'dl31_detail_registration_scope_mismatch');
  assert(isTime(registration.registeredAt) && isTime(evidence.firstScheduledAt) &&
    registration.registeredAt<evidence.firstScheduledAt,'dl31_detail_registration_clock_mismatch');
  const slots = new Map(evidence.slots.map(slot=>[slot.slot,slot.matchId]));
  assert(slots.size===evidence.plannedSeries && scope.series.length===slots.size &&
    scope.series.every(series=>slots.get(series.slot)===series.pandaScoreMeetingId),'dl31_detail_slots_mismatch');
}

function capturePlan(scope) {
  assert(scope.playedMapIds.length<=budget.maxTargetMaps,'dl31_detail_map_limit');
  return {format:'dl31-map-details-plan-v1',registrationSha256:scope.receiptSha256,
    reportSha256:scope.reportSha256,leagueId:scope.leagueId,mapIds:scope.playedMapIds};
}

function validateReceipt(record,plan,matchId,slot,attempts) {
  const {source,rawBody,observedAt} = record;
  const attempt = attempts.at(-1);
  assert(record.format==='dl31-map-detail-receipt-v1' && record.reportSha256===plan.reportSha256 &&
    record.matchId===matchId && record.kind==='raw_http' && attempt && record.attempt===attempt.attempt &&
    inCollectionWindow(observedAt) && observedAt>=attempt.at &&
    isTime(source.fetchedAt) && source.fetchedAt>=proposal.window.untilExclusive && source.fetchedAt<=observedAt &&
    typeof rawBody==='string' && Buffer.byteLength(rawBody)<=bodyLimit,'dl31_detail_receipt_binding_mismatch');
  assert(source.provider==='opendota' && source.endpoint==='/matches/'+matchId &&
    typeof source.adapterVersion==='string' && source.adapterVersion.length>0 && source.adapterVersion.length<=120 &&
    source.knownAt===null &&
    source.payloadSha256===sha(rawBody),'dl31_detail_source_binding_mismatch');
  const raw = parse(rawBody);
  assert(raw?.synthetic!==true && !Object.hasOwn(raw,'_fixture'),'dl31_detail_synthetic_body');
  const match = MatchScope.parse(raw);
  assert(match.match_id===matchId,'dl31_detail_map_id_mismatch');
  assert(match.leagueid===plan.leagueId,'dl31_detail_league_mismatch');
  const seriesKey = match.series_id && JSON.stringify(['opendota',match.series_id]);
  assert(!slot.seriesKey || !seriesKey || seriesKey===slot.seriesKey,'dl31_detail_series_mismatch');
  const startedAt = matchEventAt(match);
  assert(startedAt && startedAt>=proposal.window.fromInclusive && startedAt<proposal.window.untilExclusive &&
    completedObservation(match,source.fetchedAt) && typeof match.radiant_win==='boolean',
  'dl31_detail_completed_map_required');
  return startedAt;
}

const receiptName = id => 'map-'+id+'.json';
const attemptName = (id,index) => 'attempt-'+id+'-'+index+'.json';

async function readArchive(scope,directory,plan,registeredAt) {
  const expectedNames = new Set(['plan.json','manifest.json']);
  const receipts = new Map(), attempts = new Map(), countsByDay = new Map();
  const slots = new Map(scope.series.flatMap(slot=>slot.mapIds.map(matchId=>[matchId,slot])));
  let total = 0;
  for (const matchId of plan.mapIds) {
    const records = [];
    for (let index=1;index<=budget.maxAttemptsPerRequestKey;index++) {
      const name = attemptName(matchId,index);
      expectedNames.add(name);
      const persisted = await optional(join(directory,name),4096);
      if (!persisted) continue;
      const {data:record} = persisted;
      assert(record.format==='dl31-map-detail-attempt-v1' && record.reportSha256===plan.reportSha256 &&
        record.matchId===matchId && record.attempt===index && records.length===index-1 &&
        inCollectionWindow(record.at) && (!records.length || record.at>=records.at(-1).at),
      'dl31_detail_attempt_binding_mismatch');
      records.push({...record,sha256:sha(persisted.bytes)});
      const day = record.at.slice(0,10);
      countsByDay.set(day,(countsByDay.get(day) ?? 0)+1);
      total++;
    }
    attempts.set(matchId,records);
    const file = receiptName(matchId);
    expectedNames.add(file);
    const persisted = await optional(join(directory,file),receiptLimit);
    if (!persisted) continue;
    let startedAt;
    try { startedAt=validateReceipt(persisted.data,plan,matchId,slots.get(matchId),records); }
    catch (error) { throw Object.assign(error,{mapId:matchId}); }
    assert(!registeredAt || startedAt>registeredAt,'dl31_detail_map_started_before_registration');
    receipts.set(matchId,{matchId,file,sha256:sha(persisted.bytes)});
  }
  assert(total<=budget.maxHttpAttemptsIncludingRetries &&
    [...countsByDay.values()].every(count=>count<=budget.maxHttpAttemptsPerUtcDay),'dl31_detail_attempt_limit');
  assert((await readdir(directory)).every(name=>expectedNames.has(name) ||
    /^(plan|manifest|map-\d+|attempt-\d+-\d+)\.json\.[a-f0-9-]{36}\.tmp$/.test(name)),
  'dl31_detail_unexpected_archive_entry');
  return {receipts,attempts,countsByDay,total,slots};
}

function completeManifest(plan,state) {
  if (state.receipts.size!==plan.mapIds.length) {
    throw Object.assign(Error('dl31_detail_archive_incomplete'),{missingMapIds:plan.mapIds.filter(id=>!state.receipts.has(id))});
  }
  return bytes({...plan,format:'dl31-map-details-manifest-v1',planSha256:sha(bytes(plan)),
    receipts:plan.mapIds.map(matchId=>state.receipts.get(matchId)),
    attempts:plan.mapIds.flatMap(matchId=>state.attempts.get(matchId).map(({attempt,sha256})=>({
      file:attemptName(matchId,attempt),sha256
    }))),evaluationAllowed:false});
}

function summary(status,plan,state,extra={}) {
  return {status,registrationSha256:plan.registrationSha256,reportSha256:plan.reportSha256,
    playedMaps:plan.mapIds.length,archivedMaps:state.receipts.size,attemptsReserved:state.total,
    evaluationAllowed:false,...extra};
}

export async function verifyDl31MapDetails(scope,directory,expectedSha) {
  requireSha(expectedSha);
  const plan = capturePlan(scope);
  await bounded(join(directory,'plan.json'),65536,sha(bytes(plan)));
  const manifest = await bounded(join(directory,'manifest.json'),1048576,expectedSha);
  const state = await readArchive(scope,directory,plan);
  assert(manifest.bytes.equals(completeManifest(plan,state)),'dl31_detail_manifest_replay_mismatch');
  return summary('dl31_details_verified',plan,state,{manifestSha256:expectedSha});
}

export async function captureDl31MapDetails(scope,directory,options) {
  const plan = capturePlan(scope);
  const registration = await options.readRegistration(scope.receiptSha256);
  if (!registration) return {status:'registration_receipt_required',evaluationAllowed:false};
  checkDl31DetailRegistration(scope,registration,options);
  if (await options.readTime()<proposal.window.untilExclusive) {
    return {status:'collection_window_still_open',evaluationAllowed:false};
  }
  const entry = await lstat(directory).catch(error=>{if(error.code!=='ENOENT') throw error; return null;});
  assert(!entry || entry.isDirectory(),'dl31_detail_private_directory_required');
  if (!await optional(join(directory,'plan.json'),65536)) {
    if (!inCollectionWindow(await options.readTime())) return {status:'collection_window_closed',evaluationAllowed:false};
    await mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST') throw error;});
    assert((await lstat(directory)).isDirectory(),'dl31_detail_private_directory_required');
    await publishArchiveBytes(join(directory,'plan.json'),bytes(plan));
  }
  await bounded(join(directory,'plan.json'),65536,sha(bytes(plan)));
  const state = await readArchive(scope,directory,plan,registration.registeredAt);
  const saved = await optional(join(directory,'manifest.json'),1048576);
  if (saved) {
    assert(saved.bytes.equals(completeManifest(plan,state)),'dl31_detail_manifest_replay_mismatch');
    return summary('dl31_details_verified',plan,state,{manifestSha256:sha(saved.bytes)});
  }
  let currentMapId;
  const reserve = async () => {
    const records = state.attempts.get(currentMapId);
    const check = at => {
      if (!inCollectionWindow(at)) throw Error('dl31_detail_collection_window_closed');
      if (records.length>=budget.maxAttemptsPerRequestKey) throw Error('dl31_detail_map_attempts_exhausted');
      if ((state.countsByDay.get(at.slice(0,10)) ?? 0)>=budget.maxHttpAttemptsPerUtcDay ||
          state.total>=budget.maxHttpAttemptsIncludingRetries) throw Error('dl31_detail_attempt_budget_exhausted');
    };
    check(await options.readTime());
    await options.providerBudget.beforeRequest();
    const at = await options.readTime();
    check(at);
    const attempt = records.length+1;
    const record = {format:'dl31-map-detail-attempt-v1',reportSha256:plan.reportSha256,
      matchId:currentMapId,attempt,at};
    const data = bytes(record);
    await publishArchiveBytes(join(directory,attemptName(currentMapId,attempt)),data);
    records.push({...record,sha256:sha(data)});
    const day = at.slice(0,10);
    state.countsByDay.set(day,(state.countsByDay.get(day) ?? 0)+1);
    state.total++;
  };
  const client = new OpenDotaClient({attempts:1,maxRequests:25,maxResponseBytes:bodyLimit,
    requestsPerMinute:options.rpm,apiKey:options.apiKey}, {
    ...options.transport,signal:options.signal,budget:{
      beforeRequest:reserve,observe:(...args)=>options.providerBudget.observe(...args)
    }
  });
  const exhausted = [];
  for (const matchId of plan.mapIds) {
    if (state.receipts.has(matchId)) continue;
    const records = state.attempts.get(matchId);
    if (records.length>=budget.maxAttemptsPerRequestKey) {
      exhausted.push(matchId);
      continue;
    }
    currentMapId = matchId;
    let response;
    try { response = await client.getMatchSource(matchId); }
    catch (error) {
      if (!(error instanceof OpenDotaError)) throw error;
      return summary('dl31_details_partial',plan,state,{nextMapId:matchId,reason:error.code,
        retryAfterMs:error.retryAfterMs,exhaustedMapIds:exhausted});
    }
    const {source,rawBody} = response;
    const record = {format:'dl31-map-detail-receipt-v1',kind:'raw_http',reportSha256:plan.reportSha256,matchId,
      attempt:records.length,observedAt:await options.readTime(),source,rawBody};
    const startedAt = validateReceipt(record,plan,matchId,state.slots.get(matchId),records);
    assert(startedAt>registration.registeredAt,'dl31_detail_map_started_before_registration');
    const file = receiptName(matchId), data = bytes(record);
    await publishArchiveBytes(join(directory,file),data);
    state.receipts.set(matchId,{matchId,file,sha256:sha(data)});
  }
  if (exhausted.length) return summary('dl31_details_partial',plan,state,{
    reason:'dl31_detail_map_attempts_exhausted',exhaustedMapIds:exhausted
  });
  const manifest = completeManifest(plan,state);
  await publishArchiveBytes(join(directory,'manifest.json'),manifest);
  return summary('dl31_details_captured',plan,state,{manifestSha256:sha(manifest)});
}

async function main() {
  const [mode,reportPath,reportSha,...args] = process.argv.slice(2);
  assert(reportPath && reportSha && ((mode==='capture' && args.length===0) || (mode==='verify' && args.length===2)),
    'dl31_detail_arguments_required');
  const scope = await readDl31DetailScope(resolve(reportPath),reportSha);
  const privateRoot = await realpath(join(root,'.tools'));
  if (mode==='verify') {
    const directory = await realpath(resolve(args[0]));
    const rel = relative(privateRoot,directory);
    assert(rel && !rel.startsWith('..') && !isAbsolute(rel),
      'dl31_detail_private_directory_required');
    return verifyDl31MapDetails(scope,directory,args[1]);
  }
  assert(process.env.DATABASE_URL,'dl31_detail_database_required');
  const db = createDatabase(process.env.DATABASE_URL);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
  try {
    const pins = await readDl31SchedulePolicy();
    const rpm = Number(process.env.OPENDOTA_RPM_BUDGET ?? 45);
    const limits = {rpm,daily:Math.min(Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000),
      budget.maxHttpAttemptsPerUtcDay),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000)};
    const directory = join(privateRoot,'dl31-map-details-'+scope.receiptSha256);
    return await db.transaction().execute(async tx=>{
      const {rows:[lock]} = await sql`SELECT pg_try_advisory_xact_lock(hashtextextended('dl31_map_details',0)) AS held`.execute(tx);
      assert(lock.held,'dl31_detail_capture_already_running');
      const result = await captureDl31MapDetails(scope,directory,{...pins,rpm,signal:controller.signal,
        apiKey:process.env.OPENDOTA_API_KEY,providerBudget:new PostgresProviderBudget(db,limits),
        readRegistration:digest=>readDl31Registration(tx,digest),
        async readTime() {
          const {rows:[row]} = await sql`SELECT conditional_real_registration_clock() AS at`.execute(tx);
          return row.at.toISOString();
        }
      });
      return {...result,directory};
    });
  } finally {
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
    await db.destroy();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const result = await main();
    console.log(JSON.stringify(result,null,2));
    if (!['dl31_details_captured','dl31_details_verified'].includes(result.status)) process.exitCode = 2;
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'dl31_details_blocked',
      reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)?code:'invalid_dl31_detail_capture'}));
    process.exitCode = 1;
  }
}
