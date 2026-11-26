import assert from 'node:assert/strict';
import {sql} from '../../packages/db/dist/index.js';
import {registryHash} from '../../packages/db/dist/v1-registry.js';
import {FreshPageScheduleTargetRepository} from '../../packages/db/dist/schedule-page-freshness.js';
import {prepareScheduledReceipt,evaluateRehearsalEvidence,scheduleIdentity} from './series-forecast-postgres.mjs';

function conflict(code,currentRevision) {
  return Object.assign(new Error(code),{code,statusCode:409,currentRevision});
}

function scope(target,binding,match) {
  return {provider:target.provider,edition:target.editionId,id:target.seriesId,format:target.bestOf,
    canonical:[target.teamAId,target.teamBId],providerTeams:[binding.providerTeamAId,binding.providerTeamBId],
    tournament:match.tournament.providerTournamentId,league:match.league.providerLeagueId};
}

// The command describes the requested change. Schedule observations, resolved history and the
// execution cutoff are server inputs and may have advanced by the time the client retries.
export async function saveRevision(db,{requestId,baseRevision},input,binding) {
  assert(!db.isTransaction,'separate commit required');
  assert(Number.isSafeInteger(baseRevision) && baseRevision>=0,'invalid base revision');
  const {target,scenario}=input;
  const matchId=target.seriesId;
  const commandSha=registryHash({matchId,baseRevision,teams:[target.teamAId,target.teamBId],
    teamA:scenario.teamA,teamB:scenario.teamB,lineup:scenario.lineup});
  return db.transaction().execute(async tx=>{
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('bo3-request:' || ${requestId}::uuid::text,0))`.execute(tx);
    const prior=(await sql`SELECT revision,command_sha FROM bo3_rehearsal.revision_requests
      WHERE request_id=${requestId}::uuid`.execute(tx)).rows[0];
    if (prior) {
      if (prior.command_sha!==commandSha) throw conflict('REQUEST_REUSED',prior.revision);
      return prior.revision;
    }
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('bo3-revisions:' || ${matchId}::bigint::text,0))`.execute(tx);
    const last=(await sql`SELECT revision,input_sha,scope_sha,receipt_text::jsonb->'observation' AS observation FROM bo3_rehearsal.revisions
      WHERE match_id=${matchId} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows[0];
    const {body,digest}=await prepareScheduledReceipt(db,tx,input,binding,last?.observation);
    const {calculation,observation}=JSON.parse(body);
    const targetScope=scope(target,binding,observation.match);
    const scopeSha=registryHash(targetScope);
    if (last && last.scope_sha!==scopeSha) throw conflict('TARGET_CHANGED',last.revision);
    // Preserve the exact source bytes in the receipt. A fresh fetch of the same schedule
    // or a different request UUID alone does not change the forecasting inputs.
    const inputSha=registryHash({targetScope,scheduledAt:target.scheduledAt,history:calculation.input.history,
      scenario:calculation.input.scenario,candidate:calculation.candidate,runtime:calculation.runtime});
    let revision=last?.revision ?? 0;
    if (last?.input_sha!==inputSha) {
      if (revision!==baseRevision) throw conflict('REVISION_CHANGED',revision);
      revision++;
      await sql`INSERT INTO bo3_rehearsal.revisions(match_id,revision,input_sha,scope_sha,receipt_text,receipt_sha)
        VALUES(${matchId},${revision},${inputSha},${scopeSha},${body},${digest})`.execute(tx);
    }
    await sql`INSERT INTO bo3_rehearsal.revision_requests(request_id,command_sha,match_id,revision)
      VALUES(${requestId}::uuid,${commandSha},${matchId},${revision})`.execute(tx);
    return revision;
  });
}

async function witnessRevision(db,matchId,revision) {
  assert(!db.isTransaction,'separate commit required');
  return db.transaction().execute(async tx=>{
    const saved=(await sql`SELECT receipt_sha,receipt_text FROM bo3_rehearsal.revisions
      WHERE match_id=${matchId} AND revision=${revision} FOR UPDATE`.execute(tx)).rows[0];
    assert(saved,'revision missing');
    const {preparedAt,observation,calculation}=JSON.parse(saved.receipt_text);
    const witness=sql`SELECT to_char(seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS seen,
      schedule_eligible AND seen_at >= ${preparedAt}::timestamptz
        AND seen_at < ${observation.match.scheduledAt}::timestamptz AS timely
      FROM bo3_rehearsal.revision_witnesses WHERE match_id=${matchId} AND revision=${revision}`;
    let row=(await witness.execute(tx)).rows[0];
    if (!row) {
      await sql`LOCK TABLE upcoming_source_observations,upcoming_page_observations,journal_provider_result_receipts IN SHARE MODE`.execute(tx);
      const current=await new FreshPageScheduleTargetRepository(db).preview(matchId,tx);
      const eligible=current.eligible && current.observation.adapterVersion==='synthetic-target-test' &&
        registryHash(scheduleIdentity(current.observation.match))===registryHash(scheduleIdentity(observation.match));
      await sql`INSERT INTO bo3_rehearsal.revision_witnesses(match_id,revision,schedule_eligible)
        SELECT ${matchId},${revision},${eligible} AND NOT EXISTS (
          SELECT 1 FROM journal_provider_result_receipts WHERE provider_match_id=${matchId}
          AND (terminal OR observation_text::jsonb#>>'{data,status}' IN ('running','finished'))
        )`.execute(tx);
      row=(await witness.execute(tx)).rows[0];
    }
    return {syntheticOnly:true,revision,sha256:saved.receipt_sha,committedBy:row.seen,
      probability:row.timely ? calculation.seriesProbability : null};
  });
}

export async function captureRevision(db,command,input,binding) {
  const revision=await saveRevision(db,command,input,binding);
  return witnessRevision(db,input.target.seriesId,revision);
}

export async function reviewRevisions(db,matchId) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const {rows}=await sql`SELECT f.revision,f.receipt_text,f.receipt_sha,w.schedule_eligible,
      to_char(w.seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS seen,
      r.id::text AS result_id,r.observation_text,r.observation_sha256,r.terminal,
      r.recorded_at >= (r.observation_text::jsonb#>>'{source,fetchedAt}')::timestamptz AS source_recorded
      FROM bo3_rehearsal.revisions f LEFT JOIN bo3_rehearsal.revision_witnesses w USING(match_id,revision)
      LEFT JOIN LATERAL (SELECT * FROM journal_provider_result_receipts WHERE provider_match_id=f.match_id
        ORDER BY id DESC LIMIT 1) r ON true
      WHERE f.match_id=${matchId}
      ORDER BY (f.receipt_text::jsonb->>'preparedAt')::timestamptz DESC,f.revision DESC`.execute(tx);
    const history=[];
    let primaryRevision=null;
    for (const row of rows) {
      const reason=row.schedule_eligible===false ? 'SCHEDULE_CHANGED_BEFORE_WITNESS' :
        (await evaluateRehearsalEvidence(tx,row)).reason;
      if (primaryRevision===null && reason==='BEFORE_FIRST_MAP') primaryRevision=row.revision;
      history.push({revision:row.revision,reason,sha256:row.receipt_sha,committedBy:row.seen});
    }
    return {syntheticOnly:true,primaryRevision,history};
  });
}
