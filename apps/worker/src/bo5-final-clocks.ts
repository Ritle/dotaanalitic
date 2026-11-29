import { createHash, randomUUID } from 'node:crypto';
import { sql, type Db } from '@dota/db';
import type { PgBoss } from 'pg-boss';
import {
  captureEvidence, loadClockScopes, review, validateSources, type ClockEvidence, type FinalClockScope,
} from '../../../tools/research/bo5-final-clock.mjs';

export const BO5_CLOCK_QUEUE = 'bo5-final-clock-check';
type Capture = (scope: FinalClockScope) => Promise<ClockEvidence>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export async function checkNextBo5Clock(db: Db, scopes: FinalClockScope[], capture: Capture) {
  const lease = randomUUID();
  const targets = scopes.map(({ fixture }) => ({
    match_id: fixture.matchId, stage_id: fixture.stageId, scheduled_at: fixture.scheduledAt,
  }));
  const { rows: [claim] } = await sql<{ matchId: string }>`
    WITH due AS (
      SELECT s.match_id FROM jsonb_to_recordset(${JSON.stringify(targets)}::jsonb)
        AS s(match_id bigint, stage_id bigint, scheduled_at timestamptz)
      LEFT JOIN bo5_final_watches w ON w.match_id=s.match_id
      LEFT JOIN bo5_final_clock_checks c ON c.match_id=s.match_id
      WHERE (w.tournament_id IS NULL OR w.tournament_id=s.stage_id)
        AND coalesce(w.scheduled_at,s.scheduled_at) <= clock_timestamp()
        AND coalesce(w.scheduled_at,s.scheduled_at)+interval '48 hours' > clock_timestamp()
        AND (c.next_check_at IS NULL OR c.next_check_at<=clock_timestamp())
        AND c.last_status IS DISTINCT FROM 'binding_conflict'
        AND NOT EXISTS(SELECT 1 FROM bo5_final_clocks b WHERE b.match_id=s.match_id)
      ORDER BY c.next_check_at NULLS FIRST, s.scheduled_at, s.match_id LIMIT 1
    )
    INSERT INTO bo5_final_clock_checks AS checks (match_id,lease,next_check_at)
    SELECT match_id,${lease},clock_timestamp()+interval '2 minutes' FROM due
    ON CONFLICT(match_id) DO UPDATE SET lease=excluded.lease,next_check_at=excluded.next_check_at
    WHERE checks.next_check_at<=clock_timestamp()
      AND checks.last_status IS DISTINCT FROM 'binding_conflict'
      AND NOT EXISTS(SELECT 1 FROM bo5_final_clocks b WHERE b.match_id=checks.match_id)
    RETURNING match_id::text AS "matchId"`.execute(db);
  if (!claim) return 'idle';

  const scope = scopes.find(s => s.fixture.matchId === claim.matchId)!;
  const scopeText = JSON.stringify(scope);
  const scopeSha = sha(scopeText);
  const check = sql`match_id=${claim.matchId} AND lease=${lease}`;
  let evidence: ClockEvidence;
  let result: ReturnType<typeof review>;
  try {
    evidence = await capture(scope);
    validateSources(scope, evidence);
    result = review(scope, evidence);
  } catch (error) {
    const retryAfter = typeof error === 'object' && error !== null && 'retryAfterMs' in error
      ? error.retryAfterMs : undefined;
    const delayMs = typeof retryAfter === 'number' && Number.isSafeInteger(retryAfter)
      ? Math.max(300_000, retryAfter) : 300_000;
    await sql`UPDATE bo5_final_clock_checks SET last_status='source_error',
      next_check_at=clock_timestamp()+${delayMs}*interval '1 millisecond' WHERE ${check}`.execute(db);
    return 'source_error';
  }

  return db.transaction().execute(async tx => {
    const locked = await sql`SELECT 1 FROM bo5_final_clock_checks WHERE ${check} FOR UPDATE`.execute(tx);
    if (!locked.rows.length) return 'superseded';

    let status: string;
    if (result.status !== 'verified') {
      status = result.reason;
    } else {
      // A receipt from a machine with a fast clock cannot be recorded as already known.
      const { rows: [stamp] } = await sql<{ received: boolean }>`SELECT greatest(
        ${evidence.sources.panda.fetchedAt}::timestamptz,${evidence.sources.valve?.fetchedAt ?? null}::timestamptz,
        ${evidence.sources.openDota?.fetchedAt ?? null}::timestamptz)<=clock_timestamp() AS received`.execute(tx);
      status = 'source_clock_conflict';
      if (stamp?.received) {
        const evidenceText = JSON.stringify({ ...evidence, format: 'bo5-final-clock-input-v1', scopeSha }, null, 2) + '\n';
        const inserted = await sql`INSERT INTO bo5_final_clocks (
            match_id,edition_id,first_map_id,first_map_at,native_series_id,scope_text,scope_sha,evidence_text,evidence_sha
          ) VALUES (${claim.matchId},${scope.fixture.editionId},${result.firstMap},${result.firstMapAt},${result.nativeSeries},
            ${scopeText},${scopeSha},${evidenceText},${sha(evidenceText)})
          ON CONFLICT DO NOTHING RETURNING 1`.execute(tx);
        status = inserted.rows.length ? 'recorded' : 'binding_conflict';
      }
    }
    await sql`UPDATE bo5_final_clock_checks SET last_status=${status},
      next_check_at=clock_timestamp()+interval '5 minutes' WHERE ${check}`.execute(tx);
    return status;
  });
}

export async function registerBo5ClockWorker(
  boss: PgBoss, db: Db, env: NodeJS.ProcessEnv, capture?: Capture, scopes?: FinalClockScope[],
) {
  if (!env.PANDASCORE_API_TOKEN?.trim()) return;
  const registered = scopes ?? await loadClockScopes();
  const read = capture ?? (scope => captureEvidence(scope, undefined, { db, env, skipUnusedGrid: true }));
  await boss.createQueue(BO5_CLOCK_QUEUE, { policy: 'singleton', retryLimit: 0 });
  await boss.work(BO5_CLOCK_QUEUE, async () => ({ status: await checkNextBo5Clock(db, registered, read) }));
  await boss.schedule(BO5_CLOCK_QUEUE, '* * * * *', {}, { singletonKey: BO5_CLOCK_QUEUE });
}
