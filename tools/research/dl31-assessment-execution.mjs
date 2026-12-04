import assert from 'node:assert/strict';
import {sql} from '../../packages/db/dist/index.js';

export async function readDl31Execution(db,runId,includeReport=false) {
  const {rows:[row]}=await sql`SELECT q.run_id,q.registration_sha256,q.report_sha256,q.bundle_sha256,
    q.candidate_sha256,q.environment_sha256,s.started_at,s.synthetic_only,r.saved_at,r.result_sha256,
    ${includeReport ? sql`r.report_text` : sql`NULL`} AS report_text
    FROM dl31_assessment_reservations q JOIN dl31_registration_plans p ON p.digest=q.registration_sha256
    JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
    LEFT JOIN dl31_assessment_starts s USING (run_id) LEFT JOIN dl31_assessment_results r USING (run_id)
    WHERE q.run_id=${runId}::uuid`.execute(db);
  if (!row) return {status:'assessment_reservation_missing',runId};
  let status='assessment_reserved';
  if (row.started_at) status='assessment_started_result_unknown';
  if (row.saved_at) status='assessment_result_saved';
  return {status,runId:row.run_id,registrationSha256:row.registration_sha256,
    reportSha256:row.report_sha256,bundleSha256:row.bundle_sha256,candidateSha256:row.candidate_sha256,
    environmentSha256:row.environment_sha256,syntheticOnly:row.synthetic_only,
    startedAt:row.started_at?.toISOString()??null,savedAt:row.saved_at?.toISOString()??null,resultSha256:row.result_sha256,
    ...(includeReport && row.saved_at && {reportText:row.report_text})};
}

// Internal executor. The caller supplies the pinned inputs and the trusted numerical consumer.
export async function executeDl31Assessment(db,runId,verified,compute) {
  assert(typeof verified.syntheticOnly==='boolean' && verified.status===(verified.syntheticOnly
    ? 'synthetic_inputs_verified' : 'registered_inputs_verified'),'dl31_verified_package_required');
  const state=await readDl31Execution(db,runId);
  assert(state.status!=='assessment_reservation_missing','dl31_execution_reservation_unavailable');
  for (const key of ['registrationSha256','reportSha256','bundleSha256','candidateSha256','environmentSha256']) {
    assert(verified[key]===state[key],'dl31_execution_inputs_changed');
  }
  if (state.startedAt) {
    assert(state.syntheticOnly===verified.syntheticOnly,'dl31_execution_mode_changed');
    return state;
  }
  const claimed=await db.transaction().execute(async tx=>{
    await sql`SET LOCAL synchronous_commit='on'`.execute(tx);
    const {rows}=await sql`INSERT INTO dl31_assessment_starts(run_id,synthetic_only) VALUES(${runId}::uuid,${verified.syntheticOnly})
      ON CONFLICT(run_id) DO NOTHING RETURNING started_at`.execute(tx);
    return rows[0];
  });
  if (claimed) {
    // The start is durable before invoking the consumer. A lost worker never grants a second attempt.
    const reportText=await compute({runId,startedAt:claimed.started_at.toISOString()});
    assert(typeof reportText==='string','dl31_execution_report_text_required');
    await db.transaction().execute(async tx=>{
      await sql`SET LOCAL synchronous_commit='on'`.execute(tx);
      await sql`INSERT INTO dl31_assessment_results(run_id,report_text) VALUES(${runId}::uuid,${reportText})`.execute(tx);
    });
  }
  const latest=await readDl31Execution(db,runId);
  assert(latest.syntheticOnly===verified.syntheticOnly,'dl31_execution_mode_changed');
  return latest;
}
