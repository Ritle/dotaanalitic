import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {readSwissScheduleOperation} from './capture-dl30-swiss-schedule.mjs';
import {readRegisteredSwissScope} from './inspect-dl30-swiss-collection.mjs';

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
    if (!['swiss_schedule_page_verified','swiss_schedule_round_evidence_required'].includes(page.status)) continue;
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

export async function reviewSwissScheduleArchive(db, receiptSha256) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const scope = await readRegisteredSwissScope(tx,receiptSha256);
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
        perSeriesRoundEvidenceRequired:stage.round === null},request.operation_id));
    }
    return {...scope,status:'swiss_schedule_archive_reviewed',...summarizeSwissSchedule(pages)};
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receipt,...extra] = process.argv.slice(2);
  assert(receipt && !extra.length && process.env.DATABASE_URL,
    'usage: review-dl30-swiss-schedule-archive.mjs SWISS_RECEIPT_SHA256');
  const db = createDatabase(process.env.DATABASE_URL);
  try { console.log(JSON.stringify(await reviewSwissScheduleArchive(db,receipt),null,2)); }
  finally { await db.destroy(); }
}
