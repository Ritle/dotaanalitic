import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {isVerifiedSwissSchedulePage,projectSwissScheduleOperation,readSwissScheduleOperation} from './capture-dl30-swiss-schedule.mjs';
import {readRegisteredSwissScope,replayRegisteredSwissScope} from './inspect-dl30-swiss-collection.mjs';

export const swissReplayScopeFormat='dl30-swiss-final-replay-scope-v1';

export function summarizeSwissSchedule(pages) {
  const meetings = new Map();
  const pagesByOperation = new Map();
  const operations = [];
  for (const page of pages) {
    const previous = pagesByOperation.get(page.operationId);
    if (previous) {
      assert.deepEqual(page,previous,'swiss_schedule_operation_changed');
      continue;
    }
    pagesByOperation.set(page.operationId,page);
    operations.push({operationId:page.operationId, stageId:page.stageId, status:page.status,
      observedAt:page.observedAt ?? null, bodySha256:page.bodySha256 ?? null});
    if (!isVerifiedSwissSchedulePage(page.status)) continue;
    for (const match of page.matches) {
      const observations = meetings.get(match.matchId) ?? [];
      observations.push({operationId:page.operationId,stageId:page.stageId,round:match.round,observedAt:page.observedAt,
        scheduledAt:match.scheduledAt,teamIds:match.teamIds,opponents:match.opponents ?? []});
      meetings.set(match.matchId,observations);
    }
  }
  const roundCounts = Array(6).fill(0);
  const matches = Array.from(meetings, ([matchId,observations]) => {
    observations.sort((a,b) => a.observedAt.localeCompare(b.observedAt,'en') ||
      a.operationId.localeCompare(b.operationId,'en'));
    const rounds = new Set(observations.map(item => item.round));
    const round = rounds.size === 1 ? observations[0].round : null;
    if (round !== null) roundCounts[round-1]++;
    return {matchId,round,roundConflict:rounds.size > 1,firstObservedAt:observations[0].observedAt,
      firstPairObservedAt:observations.find(item => item.teamIds.length === 2)?.observedAt ?? null,observations};
  }).sort((a,b) => a.matchId.localeCompare(b.matchId,'en'));
  return {operations,matches,uniqueMatchCount:matches.length,roundCounts,
    unresolvedMatchCount:matches.filter(m => m.round === null).length,
    playedMapsReconciled:false,denominatorVerified:false};
}

export async function reviewSwissScheduleArchive(db, receiptSha256, {recordReplay}={}) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const {receiptEvidence,...scope} = await readRegisteredSwissScope(tx,receiptSha256,{includeEvidence:Boolean(recordReplay)});
    if (!scope.stages) return scope;
    let requests;
    try {
      const {rows} = await sql`SELECT operation_id,stage_id FROM dl30_swiss_schedule_requests
        WHERE receipt_digest=${receiptSha256} ORDER BY reserved_at,operation_id`.execute(tx);
      requests = rows;
    } catch (error) {
      if (error.code === '42P01') return {...scope,status:'swiss_schedule_archive_schema_required'};
      throw error;
    }
    const pages = [];
    for (const request of requests) {
      const stage = scope.stages.find(item => item.id === request.stage_id);
      assert(stage,'swiss_archive_stage_outside_receipt');
      pages.push(await readSwissScheduleOperation(tx,{...scope,stageId:stage.id,round:stage.round,
        perSeriesRoundEvidenceRequired:stage.round === null},request.operation_id,recordReplay?.recordPage));
    }
    if (recordReplay) recordReplay.recordRegistration({receiptEvidence,registeredAt:scope.registeredAt,observedAt:scope.observedAt});
    return {...scope,status:'swiss_schedule_archive_reviewed',...summarizeSwissSchedule(pages)};
  });
}

export async function freezeSwissReplayScope(db,receiptSha256,manifestSha256) {
  const operations=[],bodies=new Map();
  let registration;
  const recordReplay={
    recordRegistration:value=>{registration=value;},
    recordPage(page,row) {
      const {operationId,stageId,reservedAt,observedAt,bodySha256}=page;
      operations.push({operationId,stageId,reservedAt,observedAt,bodySha256,pageHeaders:row.page_headers});
      bodies.set(bodySha256,row.body);
    }
  };
  const scope=await reviewSwissScheduleArchive(db,receiptSha256,{recordReplay});
  assert(scope.status==='swiss_schedule_archive_reviewed' && scope.observedAt>=scope.window.untilExclusive,
    'swiss_replay_scope_unavailable');
  return {evidence:{format:swissReplayScopeFormat,receiptSha256,manifestSha256,...registration,operations},bodies};
}

export async function replaySwissScheduleScope(evidence,receiptSha256,manifestSha256,loadBody) {
  assert(evidence.format===swissReplayScopeFormat && evidence.receiptSha256===receiptSha256 &&
    evidence.manifestSha256===manifestSha256 && Array.isArray(evidence.operations),'swiss_replay_scope_binding');
  const scope=await replayRegisteredSwissScope(evidence);
  assert(scope.observedAt>=scope.window.untilExclusive,'swiss_replay_window_open');
  const pages=[];
  for (const {operationId,stageId,reservedAt,observedAt,bodySha256,pageHeaders} of evidence.operations) {
    const stage=scope.stages.find(entry=>entry.id===stageId);
    assert(stage && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId) &&
      /^[a-f0-9]{64}$/.test(bodySha256),'invalid_swiss_replay_operation');
    assert([reservedAt,observedAt].every(time=>typeof time==='string' && new Date(time).toISOString()===time) &&
      reservedAt>=scope.window.fromInclusive && reservedAt>=scope.registeredAt && reservedAt<=observedAt &&
      observedAt<scope.window.untilExclusive,'invalid_swiss_replay_operation_clock');
    const page=projectSwissScheduleOperation({...scope,stageId,round:stage.round,perSeriesRoundEvidenceRequired:stage.round===null},
      operationId,{receipt_digest:receiptSha256,stage_id:stageId,reserved_at:new Date(reservedAt),
        observed_at:new Date(observedAt),http_status:200,page_headers:pageHeaders,body_sha256:bodySha256,
        body:await loadBody(bodySha256)});
    assert(isVerifiedSwissSchedulePage(page.status),'swiss_replay_schedule_page_unverified');
    pages.push(page);
  }
  return {...scope,status:'swiss_schedule_archive_reviewed',...summarizeSwissSchedule(pages)};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receipt,...extra] = process.argv.slice(2);
  assert(receipt && !extra.length && process.env.DATABASE_URL,
    'usage: review-dl30-swiss-schedule-archive.mjs SWISS_RECEIPT_SHA256');
  const db = createDatabase(process.env.DATABASE_URL);
  try { console.log(JSON.stringify(await reviewSwissScheduleArchive(db,receipt),null,2)); }
  finally { await db.destroy(); }
}
