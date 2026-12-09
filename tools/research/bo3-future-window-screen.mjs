import {id} from './exposure-ledger-core.mjs';

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace(/(?<!\.\d{3})Z$/, '.000Z')) {
    throw new Error('invalid_utc_clock');
  }
  return Date.parse(value);
}

function distinctPair(ids) {
  return Array.isArray(ids) && ids.length === 2 && ids[0] !== ids[1] && ids.every(v => id(v) === v);
}

/** Metadata-only screen. A clear screen never certifies global independence or writes a registration. */
export function screenFutureBo3({checkAt,historyCutoff,rows,prior,reserved,exposedPanda,approvedStages}) {
  const cutoff=timestamp(checkAt), historyAt=timestamp(historyCutoff);
  if (historyAt>=cutoff) throw new Error('history_not_frozen_before_check');
  const originals=Map.groupBy(prior,r=>id(r.fixtureId));
  const occurrences=Map.groupBy(rows,r=>id(r.fixtureId));
  return rows.map(row=>{
    const {fixtureId,edition,stage,teamIds}=row;
    const reasons=[];
    const priorRows=originals.get(fixtureId)??[];
    const observed=timestamp(row.sourceFetchedAt);
    const scheduled=timestamp(row.scheduledAt);
    if (observed>cutoff) throw new Error('calendar_observed_after_check');
    if (occurrences.get(fixtureId).length!==1) reasons.push('duplicate_calendar_fixture');
    if (row.bestOf!==3) reasons.push('not_bo3');
    if (reserved.has(fixtureId)) reasons.push('already_reserved');
    if (exposedPanda.has(fixtureId)) reasons.push('previous_result_exposure');
    if (!edition || !stage || !approvedStages.has(edition+':'+stage)) reasons.push('stage_not_approved');
    if (!distinctPair(teamIds)) reasons.push('teams_unresolved');
    if (!priorRows.length) reasons.push('first_schedule_not_pinned');
    for (const old of priorRows) {
      if (timestamp(old.sourceFetchedAt)>observed) throw new Error('first_schedule_after_current_observation');
      if (edition!==old.edition||stage!==old.stage||old.bestOf!==row.bestOf||
          !distinctPair(old.teamIds)||!old.teamIds.every(team=>teamIds.includes(team))) {
        if (!reasons.includes('fixture_context_changed')) reasons.push('fixture_context_changed');
      }
    }
    const deadline=Math.min(scheduled,...priorRows.map(r=>timestamp(r.scheduledAt)));
    if (deadline<=cutoff) reasons.push('prestart_deadline_elapsed');
    return {fixtureId,edition,stage,scheduledAt:row.scheduledAt,deadline:new Date(deadline).toISOString(),
      status:reasons.length?'blocked':'candidate_pending_independence_and_registration',reasons};
  });
}
