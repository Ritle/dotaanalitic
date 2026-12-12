import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PandaScoreQuotaRepository, createDatabase, sql} from '../../packages/db/dist/index.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {projectSchedule, readScheduleBody} from './collect-series-upcoming-stages.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {inspectSwissCollection} from './inspect-dl30-swiss-collection.mjs';
import {upcomingScheduleUrl} from './review-series-upcoming-stages.mjs';

function pagination(headers) {
  const field = name => {
    const value = headers.get(name);
    return value && /^\d{1,9}$/.test(value) ? value : null;
  };
  return {page:field('x-page'), perPage:field('x-per-page'), total:field('x-total'),
    hasNext:/;\s*rel\s*=\s*"?next\b/iu.test(headers.get('link') ?? '')};
}

function reviewPage(preview, row) {
  const observedAt = row.observed_at.toISOString();
  const archive = {observedAt,httpStatus:row.http_status,bodySha256:row.body_sha256,bodyBytes:row.body?.length ?? null};
  if (row.failure) return {...archive,status:'swiss_schedule_attempt_failed',reason:row.failure};
  assert.equal(sha(row.body),row.body_sha256,'swiss_schedule_archive_changed');
  if (observedAt >= preview.window.untilExclusive) return {...archive,status:'swiss_schedule_response_outside_window'};
  let rows;
  try {
    const payload = parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(row.body));
    const page = row.page_headers;
    assert(Array.isArray(payload) && page.page === '1' && page.perPage === '100' && page.total === String(payload.length) &&
      page.hasNext === false && payload.length <= 100,'incomplete_schedule_page');
    rows = projectSchedule(payload,{leagueId:'4125',editionId:preview.pandaScoreEditionId,stages:[{id:preview.stageId}],
      windowStart:preview.firstSeriesStartLowerBound, windowEnd:preview.window.untilExclusive},preview.stageId,Date.parse(observedAt));
    assert(rows.every(match => match.bestOf === 3),'unexpected_series_format');
    const opponentsByMatch = new Map(payload.map(row => [String(row.id),row.opponents.map(({opponent}) => ({
      id:String(opponent.id),name:typeof opponent.name === 'string' ? opponent.name.trim() || null : null,
    }))]));
    rows = rows.map(match => ({...match,opponents:opponentsByMatch.get(match.matchId)}));
  } catch {
    return {...archive,status:'swiss_schedule_page_unverified'};
  }
  return {...archive,status:preview.perSeriesRoundEvidenceRequired ? 'swiss_schedule_round_evidence_required' : 'swiss_schedule_page_verified',
    matchCount:rows.length, matches:rows.map(match => ({...match,round:preview.round}))};
}

export const isVerifiedSwissSchedulePage=status=>['swiss_schedule_page_verified','swiss_schedule_round_evidence_required'].includes(status);

export function projectSwissScheduleOperation(preview,operationId,row) {
  if (!row) return null;
  if (row.receipt_digest !== preview.receiptSha256 || row.stage_id !== preview.stageId)
    return {status:'swiss_schedule_operation_scope_mismatch'};
  const base = {operationId,receiptSha256:preview.receiptSha256,stageId:preview.stageId,
    editionId:preview.pandaScoreEditionId,sourceUrl:upcomingScheduleUrl(preview.pandaScoreEditionId,preview.stageId).href,
    reservedAt:row.reserved_at.toISOString(),outcomeCollectionAllowed:false,assessmentAllowed:false,activationAllowed:false};
  if (!row.observed_at) return {...base,status:'swiss_schedule_inflight_outcome_unknown'};
  return {...base,...reviewPage(preview,row)};
}

export async function readSwissScheduleOperation(db, preview, operationId, recordVerified) {
  const {rows:[row]} = await sql`SELECT q.receipt_digest, q.stage_id, q.reserved_at, r.observed_at,
      r.http_status, r.page_headers, r.body, r.body_sha256, r.failure
    FROM dl30_swiss_schedule_requests q LEFT JOIN dl30_swiss_schedule_responses r USING (operation_id)
    WHERE q.operation_id=${operationId}::uuid`.execute(db);
  const page=projectSwissScheduleOperation(preview,operationId,row);
  if (recordVerified && isVerifiedSwissSchedulePage(page?.status)) recordVerified(page,row);
  return page;
}

async function fetchPage(db, url, operationId, token, fetcher) {
  const budget = new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
  try { await budget.beforeRequest(); }
  catch { return {failure:'pandascore_quota_unavailable'}; }
  const {rows:[gate]} = await sql`SELECT dl30_swiss_schedule_can_send(${operationId}::uuid) AS allowed`.execute(db);
  if (!gate.allowed) return {failure:'swiss_schedule_scope_closed'};
  let response;
  try {
    response = await fetcher(new URL(url),{method:'GET',redirect:'error',credentials:'omit',
      headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:AbortSignal.timeout(18000)});
  } catch { return {failure:'pandascore_schedule_transport_failed'}; }
  const httpStatus = response.status;
  const remaining = response.headers.get('x-rate-limit-remaining');
  try {
    await budget.observe(httpStatus,retryAfterMilliseconds(response.headers.get('retry-after'),Date.now()),
      remaining !== null && /^\d{1,9}$/.test(remaining) ? Number(remaining) : null);
  } catch {
    await response.body?.cancel().catch(() => undefined);
    return {httpStatus,failure:'pandascore_quota_observation_failed'};
  }
  if (httpStatus !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return {httpStatus,failure:'pandascore_schedule_http_error'};
  }
  try {
    const body = await readScheduleBody(response);
    if (body.includes(token)) return {httpStatus,failure:'pandascore_credential_echo'};
    return {httpStatus,body,headers:pagination(response.headers)};
  } catch { return {httpStatus,failure:'pandascore_schedule_body_unavailable'}; }
}

export async function captureSwissSchedule(db,{receiptSha256,stageId,operationId},
  {apiToken,fetcher=globalThis.fetch}={}) {
  assert(typeof operationId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(operationId),
    'expected_swiss_schedule_operation_uuid');
  operationId = operationId.toLowerCase();
  const preview = await inspectSwissCollection(db,receiptSha256,stageId);
  if (!['swiss_schedule_request_ready','swiss_collection_window_closed'].includes(preview.status)) return preview;
  let prior;
  try { prior = await readSwissScheduleOperation(db,preview,operationId); }
  catch (error) {
    if (error.code === '42P01') return {status:'swiss_schedule_archive_schema_required'};
    throw error;
  }
  if (prior) return prior;
  if (!preview.request) return preview;
  const token = apiToken?.trim();
  assert(token && /^[!-~]{1,4096}$/.test(token),'pandascore_credential_unavailable');
  const durable = action => db.transaction().execute(async tx => {
    await sql`SET LOCAL synchronous_commit='on'`.execute(tx);
    return action(tx);
  });
  let reserved;
  try {
    reserved = await durable(tx => sql`INSERT INTO dl30_swiss_schedule_requests(operation_id,receipt_digest,stage_id)
      VALUES(${operationId}::uuid,${receiptSha256},${stageId}) ON CONFLICT (operation_id) DO NOTHING RETURNING operation_id`.execute(tx));
  } catch(error) {
    if (error.message === 'dl30_swiss_schedule_scope_closed')
      return {status:'swiss_schedule_scope_closed'};
    throw error;
  }
  if (!reserved.rows.length) return readSwissScheduleOperation(db,preview,operationId);
  const {httpStatus=null, body=null, headers=null, failure=null} = await fetchPage(db,preview.request.url,operationId,token,fetcher);
  await durable(tx => sql`INSERT INTO dl30_swiss_schedule_responses(operation_id,http_status,page_headers,body,failure)
    VALUES(${operationId}::uuid,${httpStatus},${headers === null ? null : JSON.stringify(headers)}::jsonb,${body},${failure})`.execute(tx));
  return readSwissScheduleOperation(db,preview,operationId);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receiptSha256,stageId,operationId,...extra] = process.argv.slice(2);
  assert(receiptSha256 && stageId && operationId && !extra.length && process.env.DATABASE_URL,
    'usage: capture-dl30-swiss-schedule.mjs SWISS_RECEIPT_SHA256 PANDASCORE_STAGE_ID OPERATION_UUID');
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const report = await captureSwissSchedule(db,{receiptSha256,stageId,operationId},{apiToken:process.env.PANDASCORE_API_TOKEN});
    console.log(JSON.stringify(report,null,2));
  } finally { await db.destroy(); }
}
