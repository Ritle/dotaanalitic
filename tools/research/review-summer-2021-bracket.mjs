import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './research-inputs.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';
import {frozenExposures,idOverlap} from './bo3-independent-capacity.mjs';
import {verifyPlayoff,verifyStagePage} from './review-germany-2020-bracket.mjs';

const pins = {
  calendar:['.tools/pc2-capacity-2021.json','2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9'],
  panel:['.tools/s309-bo3-independent-capacity-20261207-r1.json','7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110'],
  bracket:['.tools/summer-bracket-6241-r1.json','baa1404d511cc8d24fa21ad14106487565fd9b65d3be9dc8a1a21a22929a3a8a']
};

function teamPair(ids) {
  assert(ids.length===2 && ids.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id)) && ids[0]!==ids[1],
    'invalid team pair');
  return ids.toSorted();
}

const shared=(a,b)=>a.filter(id=>b.includes(id)).length;

// Compare team recurrence within each provider's namespace and this edition only.
export function compareCandidates(teams,candidates,anchors) {
  const pair=teamPair(teams);
  return candidates.map(c=>{
    const native=teamPair(c.nativeTeams);
    const conflicts=anchors.filter(a=>shared(pair,a.teams)!==shared(native,a.nativeTeams));
    return {seriesId:c.seriesId,conflictingAnchors:conflicts.length};
  });
}

function participationSets(records,teamsByMeeting) {
  const played=new Map();
  for (const {meetingId} of records) for (const id of teamsByMeeting.get(meetingId)) {
    if (!played.has(id)) played.set(id,[]);
    played.get(id).push(meetingId);
  }
  const sets=[...played.values()].map(ids=>ids.sort().join(',')).sort();
  assert.equal(new Set(sets).size,sets.length,'ambiguous team participation');
  return sets;
}

async function review() {
  const [calendar,panel,page,protectedIds]=await Promise.all([
    pinned(...pins.calendar),pinned(...pins.panel),pinned(...pins.bracket),frozenExposures()
  ]);
  const leagueId='13228',edition='3697';
  const inventory=Object.fromEntries(Object.entries(protectedIds).map(([field,ids])=>[field,[...ids].sort()]));
  assert.equal(sha(JSON.stringify(inventory)),panel.unionInventorySha256);
  const archive=calendar.editions.find(e=>e.leagueId===leagueId && e.edition===edition);
  assert.equal(page.stage,'6241');
  verifyStagePage(archive,page);
  const linked=verifyPlayoff(page,page.edges);
  const maps=calendar.maps.rows.filter(m=>String(m.leagueid)===leagueId);
  const groups=Map.groupBy(maps,m=>m.series_id);
  const stages={rows:archive.cat.stages,total:archive.cat.stages.length};
  const scan=reviewEdition({leagueId,edition,meetings:archive.meetings,stages},
    {leagueId,edition,stages:[6241]},maps,{leagueId,candidateSeriesIds:[...groups.keys()]},calendar.registry.inventory);
  const previous=panel.historical.find(e=>e.editionId===leagueId);
  assert.deepEqual(scan.meetings.map(m=>m.meetingId).sort(),previous.rows.map(r=>r.meetingId).sort());
  const teams=new Map(page.rows.map(r=>[r.meetingId,teamPair(r.opponents)]));
  const nativeTeams=new Map(),claims=Map.groupBy(scan.meetings.flatMap(m=>m.candidates),id=>id);
  for (const id of claims.keys()) {
    const group=groups.get(id),pairs=group.map(m=>teamPair([m.radiant_team_id,m.dire_team_id]));
    for (const pair of pairs) assert.deepEqual(pair,pairs[0],'native opponents changed');
    nativeTeams.set(id,pairs[0]);
  }
  const anchors=scan.meetings.filter(m=>m.candidates.length===1 && claims.get(m.candidates[0]).length===1)
    .map(m=>({meetingId:m.meetingId,teams:teams.get(m.meetingId),nativeTeams:nativeTeams.get(m.candidates[0])}));
  const chosenTeams=new Map();
  const records=scan.meetings.map(m=>{
    const old=previous.rows.find(r=>r.meetingId===m.meetingId);
    assert.equal(old.status,'membership_pending');
    const checks=compareCandidates(teams.get(m.meetingId),
      m.candidates.map(seriesId=>({seriesId,nativeTeams:nativeTeams.get(seriesId)})),anchors);
    const compatible=checks.filter(c=>c.conflictingAnchors===0);
    assert.equal(compatible.length,1,'no unique assignment from independent intervals');
    const seriesId=compatible[0].seriesId;
    chosenTeams.set(m.meetingId,nativeTeams.get(seriesId));
    const mapIds=groups.get(seriesId).toSorted((a,b)=>Number(a.start_time)-Number(b.start_time)).map(g=>g.match_id);
    const binding=bindSeries(mapIds,archive.native.grid);
    assert.deepEqual(binding.issues,['no_valve_node']);
    assert.equal(binding.infos.length,1);
    const [info]=binding.infos;
    assert.equal(info.type,1);
    assert.equal(info.seriesId,seriesId);
    assert.deepEqual(info.maps.toSorted(),mapIds.toSorted());
    if (old.seriesId!==null) {
      assert.equal(seriesId,old.seriesId);
      assert.deepEqual(mapIds.toSorted(),old.mapIds.toSorted());
    } else assert.equal(old.mapIds.length,0);
    assert(linked.has(m.meetingId));
    return {meetingId:m.meetingId,seriesId,mapIds,previousMembership:old.membership,
      intervalCandidates:checks,pandaBracket:'linked_fixture',nativeMembership:'series_list_only',
      frozenExposureOverlap:idOverlap(protectedIds,{meetingId:m.meetingId,seriesId,mapIds})};
  });
  const series=new Set(records.map(r=>r.seriesId)),allMaps=records.flatMap(r=>r.mapIds);
  assert.equal(series.size,records.length,'reused series');
  assert.equal(new Set(allMaps).size,allMaps.length,'reused map');
  const teamSets=participationSets(records,teams);
  assert.deepEqual(teamSets,participationSets(records,chosenTeams),'inconsistent edition-wide assignment');
  return {format:'summer-2021-bracket-review-v1',pins,sources:{valve:archive.native.source,openDota:calendar.maps.source,
    schedule:archive.meetings.sources,bracket:page.source,exposureUnionSha256:panel.unionInventorySha256},
    anchorMeetings:anchors.map(a=>a.meetingId),records,summary:{played:records.length,maps:allMaps.length,
      previousLists:records.filter(r=>r.previousMembership==='series_list_only').length,nativeLists:series.size,
      linkedPlayoffBo3:records.length,verifiedTeamParticipationSets:teamSets.length,nativeNodes:archive.native.grid.nodes.length,
      frozenExposureOverlaps:records.filter(r=>r.frozenExposureOverlap).length,independentlyAdmitted:0}};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output file');
  const report=await review();
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.summary);
}
