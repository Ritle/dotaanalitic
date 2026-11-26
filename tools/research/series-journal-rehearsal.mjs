import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {sql} from '../../packages/db/dist/index.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {readRehearsalEvidence} from './series-forecast-postgres.mjs';

export async function linkRehearsalOutcome(db,id) {
  return db.transaction().execute(async tx=>{
    // Serialize outcome linking per forecast and return the committed row on retry.
    const exists = await sql`SELECT 1 FROM bo3_rehearsal.forecasts WHERE match_id=${id}::bigint FOR UPDATE`.execute(tx);
    assert.equal(exists.rows.length,1,'forecast missing');
    const evidence = await readRehearsalEvidence(tx,id);
    if (evidence.outcome) {
      await sql`INSERT INTO bo3_rehearsal.outcomes(match_id,result_receipt_id,outcome)
        VALUES(${id}::bigint,${evidence.resultId}::bigint,${JSON.stringify(evidence.outcome)}::jsonb)
        ON CONFLICT(match_id) DO NOTHING`.execute(tx);
    }
    return projectRow(tx,id,evidence);
  });
}

async function projectRow(db,id,evidence) {
  const saved = (await sql`SELECT result_receipt_id::text AS id,outcome FROM bo3_rehearsal.outcomes
    WHERE match_id=${id}::bigint`.execute(db)).rows[0];
  const changed = Boolean(saved && !isDeepStrictEqual(saved.outcome,evidence.outcome));
  const outcome = saved?.outcome ?? null;
  const {probability,committedBy,forecastSha256} = evidence;
  const reason = changed ? 'RESULT_EVIDENCE_CHANGED' : evidence.reason;
  const status = ['RESULT_EVIDENCE_CHANGED','NOT_BEFORE_FIRST_MAP','NOT_BEFORE_SCHEDULED_START','DATABASE_CLOCK_CONFLICT',
    'RESULT_SCOPE_CHANGED'].includes(reason) ? 'excluded' :
    outcome ? 'primary' : probability === null ? 'unavailable' : 'pending_verification';
  return {targetUnit:'series',matchId:id,forecastSha256,committedBy,probability,score:outcome && [outcome.scoreA,outcome.scoreB],
    resultReceiptId:saved?.id ?? null,reason,status,sourceChangedSinceRefresh:changed,
    calculationStatus:probability === null ? 'unavailable' : 'done',
    actualWinner:outcome ? (outcome.teamAWon ? 'A' : 'B') : null};
}

export async function readRehearsalJournal(db) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const {rows:ids} = await sql`SELECT match_id::text AS id FROM bo3_rehearsal.forecasts ORDER BY match_id`.execute(tx);
    const rows = [];
    for (const {id} of ids) rows.push(await projectRow(tx,id,await readRehearsalEvidence(tx,id)));
    const metrics = forecastMetrics(rows.filter(r=>r.status==='primary')
      .map(r=>({probability:r.probability,teamAWon:r.actualWinner==='A'})));
    return {syntheticOnly:true,targetUnit:'series',rows,metrics};
  });
}
