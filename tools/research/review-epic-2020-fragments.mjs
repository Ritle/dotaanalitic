import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './research-inputs.mjs';
import {review as reviewCalendar} from './review-bo3-2020-calendar.mjs';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';
import {matchWindows} from './review-germany-2020-bracket.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {frozenExposures,idOverlap} from './bo3-independent-capacity.mjs';

const pins={
  calendar:['.tools/pc2-capacity-2020.json','a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47'],
  panel:['.tools/s309-bo3-independent-capacity-20261207-r1.json','7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110'],
  valve:['.tools/epic-two-valve-r1.json','1fb0df75d3d2124f59d9cef566bef942795e3e5a7569b3d1f664a7cb3afd1e13'],
  slots:['.tools/epic-two-slots-r1.json','e533a91d182ba557a375706d45bd919b746417e1c49e60007e17450e2b645ff5']
};
const epic={league:'12548',pins,reviewCalendar,played:53,stage:5057,pendingIds:['575214','575225'],
  format:'epic-2020-fragment-audit-v1'};

function fives(rows) {
  const ids=lineup(rows);
  assert(ids && ids.every(id=>BigInt(id)<4294967295n),'incomplete or conflicting Steam32 lineup');
  return [ids.slice(0,5).sort(),ids.slice(5).sort()].map(side=>side.join(',')).sort();
}

export function inspectMapOptions(windows,grid) {
  assert([2,3].includes(windows.length),'expected BO3 game windows');
  let options=[[]];
  for (const window of windows) options=options.flatMap(prefix=>window.filter(m=>
    !prefix.length || Number(m.start_time)>=Number(prefix.at(-1).start_time)+prefix.at(-1).duration
  ).map(m=>[...prefix,m]));
  return options.map(maps=>{
    const ids=maps.map(m=>m.match_id);
    assert.equal(new Set(ids).size,ids.length);
    const {nodes,infos,issues}=bindSeries(ids,grid);
    const matchesFullNode=issues.length===0 && maps.every(m=>m.series_type===1 && m.series_id===nodes[0].seriesId);
    return {mapIds:ids,nodeIds:nodes.map(n=>n.nodeId),catalogueSeries:infos.map(s=>s.seriesId),
      issues,matchesFullNode};
  });
}

export async function reviewFragments({league,pins,reviewCalendar,played,stage,pendingIds,format}) {
  const [calendar,panel,valve,slots,exposures]=await Promise.all([
    pinned(...pins.calendar),pinned(...pins.panel),pinned(...pins.valve),pinned(...pins.slots),frozenExposures()
  ]);
  const inventory=Object.fromEntries(Object.entries(exposures).map(([field,ids])=>[field,[...ids].sort()]));
  assert.equal(sha(JSON.stringify(inventory)),panel.unionInventorySha256);
  const old=panel.historical.find(e=>e.editionId===league);
  const archive=calendar.editions.find(e=>e.leagueId===league);
  const replay=reviewCalendar(calendar).editions.find(e=>e.leagueId===league);
  assert.equal(replay.matches.length,played);
  assert.deepEqual(replay.matches.map(m=>m.meetingId).sort(),old.rows.map(m=>m.meetingId).sort());
  assert.equal(valve.league,league);
  assert.equal(valve.url,archive.native.source.url);
  assert.equal(valve.sha256,archive.native.source.sha256,'Valve source changed since the calendar review');
  const pending=[],priorMaps=new Set(),priorNodes=new Set();
  for (const m of replay.matches) {
    const frozen=old.rows.find(r=>r.meetingId===m.meetingId);
    assert.equal(frozen.seriesId,m.seriesId);
    assert.deepEqual(frozen.mapIds.toSorted(),m.mapIds.toSorted());
    if (frozen.status==='membership_pending') {
      assert(!m.seriesId && m.membership==='unresolved');
      pending.push(m.meetingId);
      continue;
    }
    assert.equal(frozen.status,'metadata_candidate');
    const binding=bindSeries(m.mapIds,archive.native.grid);
    assert.deepEqual(binding.issues,[]);
    assert.equal(binding.nodes[0].seriesId,m.seriesId);
    assert(!priorNodes.has(binding.nodes[0].nodeId));
    priorNodes.add(binding.nodes[0].nodeId);
    for(const id of m.mapIds) { assert(!priorMaps.has(id)); priorMaps.add(id); }
  }
  assert.deepEqual(pending.sort(),pendingIds);
  assert.equal(sha(slots.body),slots.sha256);
  const body=JSON.parse(slots.body);
  assert(body.err===null && body.rows.length===body.rowCount);
  const participants=Map.groupBy(body.rows,r=>r.map);
  const maps=calendar.maps.rows.filter(m=>String(m.leagueid)===league);
  const seriesMaps=Map.groupBy(maps,m=>m.series_id);
  const targetMaps=new Set();
  const records=pending.map(meetingId=>{
    const f=archive.meetings.rows.find(m=>String(m.id)===meetingId);
    assert(f.stage===stage && f.format===3 && f.status==='finished' && f.forfeit===false);
    assert(f.games.every(g=>g.status==='finished' && g.forfeit===false && g.nativeId===null));
    const games=f.games.toSorted((a,b)=>a.position-b.position);
    const windows=matchWindows(f,maps);
    assert(windows.length===3 && windows[0].length===1 && windows.every(w=>w.length));
    const opening=fives(participants.get(windows[0][0].match_id));
    const positions=windows.map((w,i)=>({position:i+1,beginAt:games[i].beginAt,endAt:games[i].endAt,candidates:w.map(m=>{
      assert(m.duration>0 && m.series_type===1 && !priorMaps.has(m.match_id) && !targetMaps.has(m.match_id));
      targetMaps.add(m.match_id);
      const infos=valve.infos.filter(s=>s.maps.includes(m.match_id));
      assert.equal(infos.length,1);
      const [info]=infos,teamIds=[m.radiant_team_id,m.dire_team_id].sort();
      assert.equal(info.type,1);
      assert.equal(info.seriesId,m.series_id);
      assert.deepEqual(info.teams,teamIds);
      assert.equal(new Set(info.maps).size,info.maps.length);
      assert.deepEqual(seriesMaps.get(m.series_id).map(row=>row.match_id).sort(),info.maps.toSorted());
      const nodes=valve.nodes.filter(n=>n.maps.includes(m.match_id));
      const original=bindSeries([m.match_id],archive.native.grid);
      assert.deepEqual(original.infos.map(s=>s.seriesId),[info.seriesId]);
      assert.deepEqual(original.infos[0].maps,info.maps);
      assert.deepEqual(original.nodes.map(n=>n.nodeId).sort(),nodes.map(n=>n.nodeId).sort());
      for (const n of nodes) {
        assert(n.started && n.completed && n.type===2 && n.seriesId===info.seriesId);
        assert.deepEqual(n.teams,teamIds);
        assert.deepEqual(n.maps,original.nodes.find(oldNode=>oldNode.nodeId===n.nodeId).maps);
        assert.deepEqual(n.maps.toSorted(),info.maps.toSorted());
      }
      const sides=fives(participants.get(m.match_id));
      return {mapId:m.match_id,seriesId:m.series_id,teamIds,startedAt:new Date(Number(m.start_time)*1000).toISOString(),
        duration:m.duration,identicalOpeningFives:sides.every((s,j)=>s===opening[j]),
        nodes:nodes.map(n=>({id:n.nodeId,groupPath:n.path.map(p=>p.id)})),
        frozenExposureOverlap:idOverlap(exposures,{meetingId,seriesId:m.series_id,mapIds:[m.match_id]})};
    })}));
    const options=inspectMapOptions(windows,archive.native.grid);
    return {meetingId,stage:f.stage,scheduledTeams:f.opponents,positions,options};
  });
  assert.deepEqual([...participants.keys()].sort(),[...targetMaps].sort());
  const expectedQuery='SELECT match_id::text AS map, player_slot, account_id::text AS account_id FROM player_matches '+
    'WHERE match_id IN ('+[...targetMaps].sort().join(',')+') ORDER BY match_id,player_slot';
  assert.equal(slots.query,expectedQuery);
  const newBindings=records.filter(r=>r.options.filter(o=>o.matchesFullNode).length===1).length;
  return {format,pins,sources:{schedule:archive.meetings.sources,
    openDota:calendar.maps.source,archivedValve:archive.native.source,valve:{url:valve.url,sha256:valve.sha256,fetchedAt:valve.fetchedAt},
    slots:{query:slots.query,fetchedAt:slots.fetchedAt,bodySha256:slots.sha256},exposureUnionSha256:panel.unionInventorySha256},
    records,summary:{played:replay.matches.length,priorFullNodes:priorNodes.size,priorMaps:priorMaps.size,
      reviewed:records.length,candidateMaps:targetMaps.size,slots:body.rows.length,newBindings,
      completeBindings:priorNodes.size+newBindings,independentlyAdmitted:0}};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output file');
  const report=await reviewFragments(epic);
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.summary);
}
