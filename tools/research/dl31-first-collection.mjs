import {sql} from '../../packages/db/dist/index.js';
import {captureFirstLeague, FirstLeagueRequest} from './dl30-first-collection.mjs';
import {id} from './exposure-ledger-core.mjs';

async function state(db, registrationSha256) {
  const {rows:[row]} = await sql`SELECT p.evidence::jsonb->>'openDotaLeagueId' AS league_id,
      (p.evidence::jsonb->>'firstScheduledAt')::timestamptz AS first_start,
      r.observed_at AS registered_at, conditional_real_registration_clock() AS checked_at,
      q.operation_id, q.endpoint, a.observed_at, a.http_status, a.result_code, a.body_sha256, octet_length(a.body) AS body_bytes
    FROM dl31_registration_receipts r JOIN dl31_registration_plans p USING (digest)
    JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
    LEFT JOIN dl31_first_requests q ON q.registration_sha256=r.digest
    LEFT JOIN dl31_first_responses a USING (operation_id)
    WHERE r.singleton AND r.digest=${registrationSha256}`.execute(db);
  return row;
}

function readResult(row, operationId) {
  if (!row) return {status:'registration_receipt_required'};
  if (row.operation_id !== operationId) return {status:'operation_already_reserved',operationId:row.operation_id};
  if (!row.observed_at) return {status:'inflight_outcome_unknown',operationId};
  return {status:row.body_sha256 ? 'archived' : 'attempt_failed',operationId,endpoint:row.endpoint,
    observedAt:row.observed_at.toISOString(),httpStatus:row.http_status,validationCode:row.result_code,
    bodySha256:row.body_sha256,bodyBytes:row.body_bytes};
}

export async function collectDl31FirstLeague(db, raw, {fetchProvider=globalThis.fetch,signal:callerSignal}={}) {
  const {registrationSha256,operationId} = FirstLeagueRequest.parse(raw);
  let preview;
  try { preview = await state(db, registrationSha256); }
  catch (error) {
    if (error.code === '42P01') return {status:'collection_schema_required'};
    throw error;
  }
  if (!preview || preview.operation_id) return readResult(preview, operationId);
  if (preview.checked_at < preview.first_start || preview.checked_at < preview.registered_at ||
    preview.checked_at >= new Date('2027-02-02T00:00:00Z')) return {status:'collection_window_closed'};

  const leagueId = id(preview.league_id);
  const endpoint = '/leagues/' + leagueId + '/matches';
  const deadline = AbortSignal.timeout(30000);
  const signal = callerSignal ? AbortSignal.any([callerSignal,deadline]) : deadline;
  signal.throwIfAborted();
  const reservation = await db.transaction().execute(async tx => {
    await sql`SET LOCAL synchronous_commit='on'`.execute(tx);
    return sql`INSERT INTO dl31_first_requests(registration_sha256,operation_id,endpoint)
      VALUES(${registrationSha256},${operationId}::uuid,${endpoint})
      ON CONFLICT(registration_sha256) DO NOTHING RETURNING operation_id`.execute(tx);
  });
  if (!reservation.rows.length) return readResult(await state(db, registrationSha256), operationId);

  const {httpStatus,body,failure} = await captureFirstLeague(db,{leagueId,endpoint},fetchProvider,signal,async () => {
    const {rows:[row]} = await sql`SELECT dl31_first_request_in_window(${operationId}::uuid) AS allowed`.execute(db);
    return row.allowed;
  });
  await db.transaction().execute(async tx => {
    await sql`SET LOCAL synchronous_commit='on'`.execute(tx);
    await sql`INSERT INTO dl31_first_responses(operation_id,http_status,result_code,body)
      VALUES(${operationId}::uuid,${httpStatus},${failure},${body})`.execute(tx);
  });
  return readResult(await state(db, registrationSha256), operationId);
}
