import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {refinePairs} from './bind-2025-bo3-meetings.mjs';
import {bindCompleteSchedule} from './reconcile-fissure-playground-schedule.mjs';
import {reconcileCompleteSchedule} from './reconcile-complete-bo3-schedule.mjs';
import {pinned,sha} from './research-inputs.mjs';

export function resolveParallel(review,opponents,mapTeams,maps,inventory) {
  const ambiguous = review.meetings.filter(m => m.candidates.length>1);
  assert.deepEqual(opponents.map(o => String(o.id)).sort(),ambiguous.map(m => m.meetingId).sort());
  const exact = refinePairs(ambiguous,opponents,mapTeams,maps);
  const confirmed = new Map(exact.filter(m => m.candidates.length===1).map(m => [m.meetingId,m.candidates[0]]));
  const claimed = new Set(confirmed.values());
  assert.equal(claimed.size,confirmed.size,'Duplicate exact-pair claim');
  const narrowed = review.meetings.map(m => {
    if (m.candidates.length<=1) return m;
    if (confirmed.has(m.meetingId)) return {...m,candidates:[confirmed.get(m.meetingId)]};
    // The other time-compatible series must already belong to a different exact pair.
    // bindCompleteSchedule also requires a common literal opponent on *every* remaining map.
    return {...m,candidates:m.candidates.filter(id => !claimed.has(id))};
  });
  return bindCompleteSchedule({...review,meetings:narrowed},opponents,mapTeams,maps,inventory).map(row => {
    if (confirmed.has(row.meetingId)) return {...row,binding:'intervals_and_both_opponents'};
    if (ambiguous.some(m => m.meetingId===row.meetingId)) return {...row,binding:'other_series_claimed_and_one_opponent'};
    return row;
  });
}

async function bindParallel(review,maps,inventory,archived) {
  const pins = {meeting:'2a1576d5cdc068ac65b59ab4012a6c24a0fc3543f15dd25a1c72220f260cb517',
    native:'ee231ad27990d5b70df1ca2b8f28a0ca001e5855444c079f744e5223f3ce0d1f'};
  const pairEvidence = archived ? archived.pairEvidence : {};
  for (const [key,digest] of Object.entries(pins)) {
    if (!archived) pairEvidence[key] = await pinned('.tools/ewc25-parallel-'+key+'.json',digest);
    assert.equal(sha(JSON.stringify(pairEvidence[key])+'\n'),digest);
  }
  return {rows:resolveParallel(review,pairEvidence.meeting.rows,pairEvidence.native.rows,maps,inventory),pairEvidence};
}

const policy = {name:'Esports World Cup 2025',leagueId:'18375',edition:'9423',stages:[16934,16935,16936,16937,17074,16929],
  timeZone:'Asia/Riyadh',catalogEntry:['Esports World Cup','2025'],format:'bo3-ewc25-schedule-review-v1',
  scheduleSha:'83dafb917cfadd82938e9b1b9b37a83c168cb238daddd55d2dd3abf3d51e39af',bindParallel};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reconcileCompleteSchedule(policy,process.argv.slice(2));
}
