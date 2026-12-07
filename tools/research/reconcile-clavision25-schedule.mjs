import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {bindCompleteSchedule} from './reconcile-fissure-playground-schedule.mjs';
import {reconcileCompleteSchedule} from './reconcile-complete-bo3-schedule.mjs';
import {pinned,sha} from './research-inputs.mjs';
import {SERIES_RELEASE_SCOPE} from './series-release-scope.mjs';

// Two provider meetings span multiple native series IDs. Preserve those IDs exactly as observed.
export function bindSplitMeeting(meeting, opponent, teams, maps, inventory) {
  assert(meeting.id===opponent.id && meeting.stage===opponent.stage && meeting.format===3 &&
    meeting.status==='finished' && meeting.forfeit===false);
  const games = meeting.games.filter(g => g.status==='finished').sort((a,b) => a.position-b.position);
  assert([2,3].includes(games.length) && meeting.games.every(g => ['finished','not_started'].includes(g.status)));
  assert.equal(new Set(meeting.games.map(g => g.position)).size,meeting.games.length);
  const cutoff = Date.parse(SERIES_RELEASE_SCOPE.completedBefore);
  const picks = games.map((game,i) => {
    const begin = Date.parse(game.beginAt), end = Date.parse(game.endAt);
    assert(game.position===i+1 && game.forfeit===false && begin<end && end<cutoff &&
      begin<Date.parse(meeting.endAt) && end>Date.parse(meeting.beginAt) &&
      (!i || Date.parse(games[i-1].endAt)<=begin));
    const overlaps = maps.filter(map => {
      const start = Number(map.start_time)*1000, finish = start+map.duration*1000;
      return map.series_type===1 && start>0 && Number.isSafeInteger(map.duration) && map.duration>0 &&
        finish<cutoff && start<end && finish>begin &&
        (game.nativeId===null || String(game.nativeId)===map.match_id);
    });
    const matches = overlaps.filter(map => {
      const observations = teams.filter(t => t.match_id===map.match_id && t.series_id===map.series_id);
      assert.equal(observations.length,1,'Missing or duplicate opponent evidence for overlapping map');
      const {radiant_name,dire_name} = observations[0];
      return opponent.teams.some(name => name.trim() && [radiant_name,dire_name].some(
        team => team?.trim().toLowerCase()===name.trim().toLowerCase()));
    });
    assert.equal(matches.length,1,'Expected one time-compatible map with a matching opponent');
    return matches[0];
  });
  const mapIds = picks.map(m => m.match_id);
  assert.equal(new Set(mapIds).size,mapIds.length);
  for (let i=1;i<picks.length;i++) {
    assert(Number(picks[i-1].start_time)+picks[i-1].duration<=Number(picks[i].start_time));
  }
  const seriesIds = [...new Set(picks.map(m => m.series_id))];
  assert(seriesIds.length>1 && seriesIds.every(id => /^[1-9]\d*$/.test(id)));
  const meetingId = String(meeting.id);
  const hits = {meeting:inventory.pandaScoreMeetingIds.includes(meetingId),
    seriesIds:seriesIds.filter(id => inventory.openDotaSeriesIds.includes(id)),maps:mapIds.filter(id => inventory.mapIds.includes(id))};
  return {meetingId,stage:meeting.stage,seriesIds,mapIds,hits,binding:'map_intervals_and_opponent',
    directHit:hits.meeting || hits.maps.length>0 || hits.seriesIds.length>0};
}

async function bindSchedule(review,maps,inventory,archived,meetings) {
  const pairEvidence = archived ? archived.pairEvidence : {};
  const pins = {meeting:'814042937dad6e2b05e46f3e10e193249f964966d9765369144725bcbab72898',
    native:'31c71c0ab41e58e1407876d94f346afbb2e924e9cd6081b8a7fe099b2e09334d'};
  for (const [key,digest] of Object.entries(pins)) {
    if (!archived) pairEvidence[key]=await pinned('.tools/snow-split-'+key+'.json',digest);
    assert.equal(sha(JSON.stringify(pairEvidence[key])+'\n'),digest);
  }
  const split = review.meetings.filter(m => !m.candidates.length);
  assert.deepEqual(split.map(m => m.meetingId).sort(),pairEvidence.meeting.rows.map(o => String(o.id)).sort());
  const whole = bindCompleteSchedule({...review,meetings:review.meetings.filter(m => m.candidates.length)},[],[],maps,inventory);
  const rows = [...whole,...pairEvidence.meeting.rows.map(opponent =>
    bindSplitMeeting(meetings.rows.find(m => m.id===opponent.id),opponent,pairEvidence.native.rows,maps,inventory))];
  // A native fragment cannot justify more than one provider meeting.
  const ids = rows.flatMap(r => r.seriesIds ?? [r.seriesId]);
  assert.equal(new Set(ids).size,ids.length);
  return {rows,pairEvidence};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  await reconcileCompleteSchedule({name:'Clavision Masters 2025: Snow-Ruyi',leagueId:'18359',edition:'9474',
    stages:[17069,17070,17071],timeZone:'Asia/Shanghai',catalogEntry:['Clavision Snow Ruyi Invitational','2025'],
    format:'bo3-clavision25-schedule-review-v1',scheduleSha:'3df93b07fdc4bd6ce6b2c053e0fe1f2b082e53bf85edaf5d798a4c0c1f312bc7',
    bindParallel:bindSchedule},process.argv.slice(2));
}
