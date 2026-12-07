import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned} from './research-inputs.mjs';
import {review as reviewCalendar} from './review-bo3-2020-calendar.mjs';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';

const pins = {
  calendar: ['.tools/pc2-capacity-2020.json','a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47'],
  panel: ['.tools/s309-bo3-independent-capacity-20261207-r1.json','7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110'],
  group: ['.tools/germany-bracket-4888-r1.json','65661f87b05b93af2729c415d62bf48c7032ed88037695a33c4e8f25077f2066'],
  playoff: ['.tools/germany-bracket-4908-r1.json','9fc72b561e3954e38a4dd7ed913ec02e727e4145d0301a1601d5b8dccef8e471'],
  edges: ['.tools/germany-bracket-4908-edges-r1.json','9d541b6d82b0fb6460a85ebcec6a01722d74faee41d3fea3c119ae62e8b6b237']
};

function sameIds(a,b) {
  assert.equal(new Set(a).size,a.length,'repeated ID');
  assert.deepEqual(a.toSorted(),b.toSorted());
}

// Only use endpoint references and time. Never emit routes between named participants.
export function linkedNodes(rows,edges) {
  sameIds(edges.map(e=>e.id), rows.map(r=>r.meetingId));
  const byId = new Map(rows.map(r=>[r.meetingId,r]));
  const linked = new Set();
  for (const edge of edges) {
    const row = byId.get(edge.id);
    assert.equal(edge.stage,row.stage);
    assert.equal(edge.previous.length,row.previousCount);
    assert.equal(new Set(edge.previous).size,edge.previous.length);
    for (const id of edge.previous) {
      const feeder = byId.get(id);
      assert(feeder && id!==edge.id && feeder.stage===row.stage,'invalid predecessor');
      assert(Date.parse(feeder.begin)<Date.parse(feeder.end) && Date.parse(feeder.end)<=Date.parse(row.begin),'invalid feeder time');
      linked.add(id);
      linked.add(edge.id);
    }
  }
  return linked;
}

export function matchWindows(fixture,maps) {
  const games = fixture.games.filter(g=>g.status==='finished').toSorted((a,b)=>a.position-b.position);
  assert([2,3].includes(games.length) && games.every((g,i)=>g.position===i+1 && Date.parse(g.beginAt)<Date.parse(g.endAt)));
  return games.map(game=>maps.filter(m=>{
    const start = Number(m.start_time)*1000;
    return start<Date.parse(game.endAt) && start+m.duration*1000>Date.parse(game.beginAt);
  }));
}

export function verifyStagePage(archive,page) {
  assert.equal(page.source.endpoint,'/tournaments/'+page.stage+'/brackets?sort=-id&page=1&per_page=100');
  const fixtures = archive.meetings.rows.filter(f=>String(f.stage)===page.stage);
  sameIds(page.rows.map(r=>r.meetingId),fixtures.map(f=>String(f.id)));
  for (const f of fixtures) {
    const row = page.rows.find(r=>r.meetingId===String(f.id));
    assert.deepEqual([row.stage,row.format,row.status,row.begin,row.end],[f.stage,f.format,f.status,f.beginAt,f.endAt]);
    sameIds(row.opponents,f.opponents.map(o=>String(o.id)));
    assert.deepEqual(row.games, f.games.map(g=>({position:g.position,status:g.status,begin:g.beginAt,end:g.endAt,native:g.nativeId})));
  }
}

export function verifyPlayoff(playoff,edges) {
  const linked = linkedNodes(playoff.rows,edges);
  const finals = playoff.rows.filter(r=>r.format===5);
  assert.equal(finals.length,1);
  const graph = new Map(edges.map(e=>[e.id,e.previous]));
  const reachable = new Set(), pending = [finals[0].meetingId];
  while (pending.length) {
    const id = pending.pop();
    if (reachable.has(id)) continue;
    reachable.add(id);
    pending.push(...graph.get(id));
  }
  sameIds([...reachable],playoff.rows.map(r=>r.meetingId));
  return linked;
}

async function review() {
  const [calendar,panel,group,playoff,edges] = await Promise.all(Object.values(pins).map(args=>pinned(...args)));
  const archive = calendar.editions.find(e=>e.leagueId==='12436');
  const historic = reviewCalendar(calendar).editions.find(e=>e.leagueId==='12436');
  const fixed = panel.historical.find(e=>e.editionId==='12436');
  sameIds(historic.matches.map(m=>m.meetingId),fixed.rows.map(r=>r.meetingId));
  const pages = [group,playoff];
  for (const page of pages) verifyStagePage(archive,page);
  assert(group.rows.every(r=>r.previousCount===0));
  assert.equal(edges.source.endpoint,playoff.source.endpoint);
  const linked = verifyPlayoff(playoff,edges.edges);
  const maps = calendar.maps.rows.filter(m=>String(m.leagueid)==='12436');
  const records = historic.matches.map(m=>{
    const fixture = archive.meetings.rows.find(f=>String(f.id)===m.meetingId);
    const old = fixed.rows.find(r=>r.meetingId===m.meetingId);
    assert.equal(old.status,'membership_pending');
    assert.equal(old.seriesId,m.seriesId);
    sameIds(old.mapIds,m.mapIds);
    const windows = matchWindows(fixture,maps);
    assert(windows.every(w=>w.length===1),'missing or ambiguous game interval');
    const ordered = windows.map(w=>w[0]), mapIds=ordered.map(r=>r.match_id);
    assert.equal(new Set(mapIds).size,mapIds.length);
    assert(ordered.every((r,i)=>i===0 || Number(r.start_time)>=Number(ordered[i-1].start_time)+ordered[i-1].duration));
    const pair = r=>[r.radiant_team_id,r.dire_team_id].sort();
    assert(pair(ordered[0]).every(id=>/^[1-9]\d*$/.test(id)) && new Set(pair(ordered[0])).size===2);
    assert(ordered.every(r=>r.series_type===1 && r.duration>0));
    for (const r of ordered) sameIds(pair(r),pair(ordered[0]));
    const seriesIds = [...new Set(ordered.map(r=>r.series_id))];
    for (const seriesId of seriesIds) {
      const ids = ordered.filter(r=>r.series_id===seriesId).map(r=>r.match_id);
      sameIds(ids,maps.filter(r=>r.series_id===seriesId).map(r=>r.match_id));
      const info = bindSeries(ids,archive.native.grid);
      assert.deepEqual(info.issues,['no_valve_node']);
      assert(info.infos.length===1 && info.infos[0].seriesId===seriesId && info.infos[0].type===1);
      sameIds(ids,info.infos[0].maps);
    }
    if (m.seriesId) {
      assert.deepEqual(seriesIds,[m.seriesId]);
      sameIds(mapIds,m.mapIds);
    } else assert(seriesIds.length>1,'unexplained omission');
    return {meetingId:m.meetingId,stage:m.stage,mapIds,seriesIds,
      pandaBracket:linked.has(m.meetingId)?'linked_fixture':'stage_listing',
      nativeMembership:m.seriesId?'series_list_only':'split_series_ids'};
  });
  assert.equal(new Set(records.flatMap(r=>r.mapIds)).size,records.reduce((n,r)=>n+r.mapIds.length,0),'shared game');
  const allSeries=records.flatMap(r=>r.seriesIds);
  assert.equal(new Set(allSeries).size,allSeries.length,'native series reused');
  return {format:'germany-2020-bracket-review-v1',pins,
    sources:{valve:archive.native.source,openDota:calendar.maps.source,schedule:archive.meetings.sources,
      stagePages:pages.map(p=>p.source),playoffReferences:edges.source},
    records,summary:{played:records.length,nativeLists:records.filter(r=>r.seriesIds.length===1).length,
      split:records.filter(r=>r.seriesIds.length>1).length,linkedPlayoffBo3:records.filter(r=>r.pandaBracket==='linked_fixture').length,
      nativeNodes:archive.native.grid.nodes.length,independentlyAdmitted:0}};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output file');
  const report=await review();
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.summary);
}
