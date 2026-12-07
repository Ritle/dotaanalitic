import assert from 'node:assert/strict';
import {lineup} from './review-earlier-bo3-history.mjs';
import {review} from './review-bo3-2022-schedule.mjs';
import {pinned,sha} from './research-inputs.mjs';

const legacyReportSha256='2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223';

export function compareMemberWitnesses(player,earlier,current) {
  const matches=earlier.filter(m=>m.slots.some(s=>s.account_id===player.account));
  const ids=matches.map(m=>m.match_id).sort();
  const reverified=matches.filter(m=>{
    const observed=current.get(m.match_id);
    return observed?.series_id===m.series_id && observed.slots.some(s=>s.account_id===player.account);
  });
  return {slot:player.slot,account:player.account,legacyMapIds:ids,
    legacySeriesIds:[...new Set(matches.map(m=>m.series_id))].sort(),
    alsoInBoundedVerifiedHistory:ids.filter(id=>player.verifiedMaps.includes(id)),
    reverifiedLegacyMapIds:reverified.map(m=>m.match_id).sort(),currentVerifiedCount:player.verifiedMaps.length};
}

export async function compareStockholmArchive(scope,meetings,checked,supplementalReceipt) {
  const [archive,brackets]=await Promise.all([pinned(...scope.teamPin),pinned(...scope.schedulePin)]);
  const replay=review(archive,brackets);
  assert.equal(sha(JSON.stringify(replay,null,2)+'\n'),legacyReportSha256,'archived calendar replay changed');
  const edition=replay.editions.find(e=>e.leagueId===scope.league);
  const byMeeting=new Map(edition.matches.map(m=>[m.meetingId,m]));
  const roster=Map.groupBy(archive.history.roster.rows,r=>r.match_id);
  for (const meeting of meetings) {
    const old=byMeeting.get(meeting.meetingId);
    assert(old && old.seriesId===meeting.seriesId && old.firstMap===meeting.mapId &&
      Date.parse(old.startedAt)===1000*meeting.start,'archived target binding changed');
    assert.deepEqual(lineup(roster.get(old.firstMap)),meeting.members.map(p=>p.account),'archived opening slots changed');
  }
  const target=meetings.find(m=>m.meetingId==='631888');
  assert(target && byMeeting.get(target.meetingId).fiveVerified);
  const identities=new Map(archive.identities.identities.filter(r=>r.status==='verified' && r.playerId && r.observationIds.length)
    .map(r=>[r.account,r.playerId]));
  const rejected=new Set(replay.witnessPool.rejected.map(r=>r.series));
  const groups=Map.groupBy(archive.history.groups.flatMap(page=>page.rows),m=>m.series_id);
  const accepted=[...groups].filter(([series])=>!rejected.has(series)).map(([,g])=>g);
  assert.equal(accepted.length,replay.witnessPool.series);
  assert.equal(accepted.flat().length,replay.witnessPool.maps);
  const earlier=accepted.filter(g=>g.every(m=>{
    const accounts=lineup(m.slots);
    return m.start_time+m.duration<target.start && accounts.every(a=>identities.has(a)) &&
      new Set(accounts.map(a=>identities.get(a))).size===10;
  })).flat();
  const eligible=new Set(checked.accepted.filter(g=>g.verified && g.completedAt<target.start).map(g=>g.series));
  const current=new Map(checked.validMaps.filter(m=>eligible.has(m.series_id)).map(m=>[m.match_id,m]));
  const members=target.members.map(p=>compareMemberWitnesses(p,earlier,current));
  assert(members.every(p=>identities.has(p.account) && p.legacyMapIds.length>=5));
  assert.deepEqual(new Set(members.flatMap(p=>p.legacySeriesIds)),new Set(scope.legacySeries));
  const missingSeries=scope.legacySeries.filter(id=>!checked.grouped.has(id));
  return {meetingId:target.meetingId,seriesId:target.seriesId,firstMap:target.mapId,legacyReportSha256,supplementalReceipt,
    missingSeries,rejectedSeries:checked.rejected,unlinkedSeries:checked.accepted.filter(g=>!g.verified).map(g=>g.series),
    originalEvidencePassesToday:missingSeries.length?null:target.tenVerified && members.every(p=>p.reverifiedLegacyMapIds.length>=5),
    archivedRosterFetchedAt:archive.history.roster.fetchedAt,archivedIdentityObservedAt:archive.identities.observedAt,
    archivedThresholdPassed:true,currentThresholdPassed:target.fiveVerified,members};
}
