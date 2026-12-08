import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {resolve} from './reconcile-dubai22-playin.mjs';
import {matchSlot} from './reconcile-snow24.mjs';
import {editionTeamBindings} from './reconcile-universe4-schedule.mjs';
import {possibleWinners} from './reconcile-yerevan-disclosures.mjs';
import {pinned} from './research-inputs.mjs';

const pins = {
  schedule:'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d',
  archive:'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  calendar:'2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223',
  registry:'88d152cdba622c25768d236249019442f4abe1b295f5430ead6b45215e5551ee',
  second:'339216032ff27ce03d675271b0b3b6a918d33a760a87195d981ad72cade099da',
  edges:'9a60a42fe432ec281fc5dd3aa9e9c63b3ee93c6032ceaf11fadeb42c7b1951c8',
  pandaEdges:'41cf5f2c1db7d040ed9739a3a43634eb275e98582ba01e6047725c702d9b074b',
};
const one = (values, message) => {assert.equal(values.length,1,message); return values[0];};
const pair = ids => [...ids].sort().join(',');
const norm = label => label.toLowerCase().trim();

// Scope the pair to played BO3 nodes and the fixture interval: this pair also met earlier.
export function selectNode(fixture, ids, groups, grid) {
  const teamPair=pair(ids);
  const node=one(grid.nodes.filter(n=>{
    if(n.type!==2 || !n.started || !n.completed) return false;
    const g=groups.get(n.seriesId);
    return g && pair(g.sides.map(s=>s[0]))===teamPair &&
      g.maps.some(m=>m.start<Date.parse(fixture.endAt) && m.end>Date.parse(fixture.beginAt));
  }), 'No unique completed BO3 node for both teams and fixture time');
  const maps=groups.get(node.seriesId).maps;
  assert(maps.every(m=>m.series_type===1));
  const ordered=maps.map(m=>m.id);
  for(const rows of [grid.nodes,grid.infos]){
    const entry=one(rows.filter(n=>n.seriesId===node.seriesId || n.maps.some(id=>ordered.includes(id))), 'Valve series collision');
    assert.equal(entry.seriesId,node.seriesId);
    assert.deepEqual(entry.maps,ordered);
  }
  assert.equal(grid.infos.find(n=>n.seriesId===node.seriesId).type,1);
  return {node,maps};
}

export function ambiguousSlots(games, maps, teamPair) {
  const positions=games.map((g,i)=>{
    assert.equal(g.position,i+1);
    const candidates=matchSlot(g,teamPair,maps);
    assert(candidates.length,'No match for game interval');
    return {position:g.position,providerStart:g.beginAt,providerEnd:g.endAt,candidates};
  });
  const all=positions.flatMap(p=>p.candidates);
  assert.equal(new Set(all).size,all.length,'An ID overlaps multiple positions');
  assert.deepEqual(all.toSorted(),maps.map(m=>m.id).sort(),'Unexplained native map');
  return positions;
}

async function main([schedulePath,archivePath,receipts,output,...rest]) {
  assert(output && !rest.length,'Expected schedule, native archive, receipt directory and new output');
  const files=[schedulePath,archivePath,'docs/evidence/s3-09-bo3-2022-review.json',
    ...['arl22-before.json','arl22-second.json','arl22-edges.json','arl22-panda-edges.json'].map(n=>receipts+'/'+n)];
  const [schedule,archive,calendar,registry,second,edges,pandaEdges]=await Promise.all(files.map((p,i)=>pinned(p,Object.values(pins)[i])));
  const edition=one(schedule.base.sources.filter(s=>s.source.leagueId==='14417')).source;
  assert.equal(edition.edition,'4910');
  const fixtures=edition.meetings.rows, byId=new Map(fixtures.map(f=>[String(f.id),f]));
  assert.equal(byId.size,edition.meetings.total);
  const teams=schedule.teams.rows.filter(t=>t.leagueid===14417);
  const meta=archive.metadata.rows.filter(m=>m.leagueid===14417);
  assert.deepEqual(teams.map(t=>t.match_id).sort(),meta.map(m=>m.match_id).sort());
  const native=one(archive.grids.filter(g=>new URL(g.url).searchParams.get('league_id')==='14417'));
  const groups=new Map();
  for(const m of meta){
    const t=one(teams.filter(t=>t.match_id===m.match_id));
    const sides=[[t.radiant_team_id,norm(t.radiant_name)],[t.dire_team_id,norm(t.dire_name)]].sort();
    assert(sides.every(([id,name])=>/^[1-9]\d*$/.test(id) && name) && sides[0][0]!==sides[1][0]);
    const g=groups.get(m.series_id)??{sides,maps:[]}; assert.deepEqual(sides,g.sides);
    const start=Number(m.start_time)*1000, end=start+m.duration*1000;
    assert(Number.isSafeInteger(start) && Number.isSafeInteger(end) && end>start);
    g.maps.push({...m,...t,id:m.match_id,teamPair:pair(sides.map(s=>s[0])),start,end});
    groups.set(m.series_id,g);
  }
  for(const g of groups.values())g.maps.sort((a,b)=>a.start-b.start);
  const nativeLabels=new Set([...groups.values()].flatMap(g=>g.sides.map(s=>s[1])));
  const fnaticControls=fixtures.filter(f=>f.format===2 && f.status==='finished' && !f.forfeit &&
    Date.parse(f.endAt)<Date.parse(byId.get('644768').beginAt) && f.opponents.some(o=>o.id===1664) &&
    f.opponents.some(o=>nativeLabels.has(norm(o.name))));
  const controls=fnaticControls.map(f=>{
    const games=f.games.toSorted((a,b)=>a.position-b.position);
    assert(games.length===2 && games.every((g,i)=>g.position===i+1 && g.status==='finished' && !g.forfeit));
    const candidates=[...groups].filter(([,g])=>g.maps.length===2 && g.maps.every((m,i)=>
      m.start<Date.parse(games[i].endAt) && m.end>Date.parse(games[i].beginAt) &&
      (games[i].nativeId===null || String(games[i].nativeId)===m.id))).map(([id])=>id);
    return {meetingId:String(f.id),labels:f.opponents.map(o=>norm(o.name)),candidates};
  });
  const {names,witnesses}=editionTeamBindings(controls,groups);
  const prior=one(calendar.editions.filter(e=>e.leagueId==='14417')).matches;
  const reviewed=prior.filter(m=>m.status==='time_unresolved');
  assert.deepEqual(reviewed.map(m=>m.meetingId).sort(),['644768','644781']);
  const rows=reviewed.map(r=>{
    const f=byId.get(r.meetingId); assert(f.format===3 && f.stage===8676 && f.status==='finished' && !f.forfeit);
    const teamIds=f.opponents.map(o=>names.get(norm(o.name)));assert(teamIds.every(Boolean));
    const {node,maps}=selectNode(f,teamIds,groups,native.grid);
    const common={meetingId:r.meetingId,teamIds,seriesId:node.seriesId,nodeId:node.nodeId,
      directMeetingHit:registry.hits.pandaScoreMeetingIds.includes(r.meetingId),
      directSeriesHit:registry.hits.openDotaSeriesIds.includes(node.seriesId),
      directMapHits:maps.map(m=>m.id).filter(id=>registry.hits.mapIds.includes(id))};
    assert(registry.ids.pandaScoreMeetingIds.includes(r.meetingId) && registry.ids.openDotaSeriesIds.includes(node.seriesId)
      && maps.every(m=>registry.ids.mapIds.includes(m.id)));
    if(maps.length===f.games.length){
      const {positions}=resolve(f,teamIds,maps,native.grid);
      return {...common,binding:'complete',positions};
    }
    assert(maps.length>f.games.length && f.games.length===3);
    assert.equal(second.meetingId,r.meetingId);
    assert(second.position===2 && !second.nativeIds.length && second.detail.status===403);
    return {...common,binding:'ambiguous_game',positions:ambiguousSlots(f.games.toSorted((a,b)=>a.position-b.position),maps,pair(teamIds)),
      nativeIntervals:maps.map(m=>({mapId:m.id,start:new Date(m.start).toISOString(),end:new Date(m.end).toISOString()})),
      secondGameReference:second};
  });
  const bySeries=new Map(prior.filter(m=>m.candidates.length===1).map(m=>[m.candidates[0],m.meetingId]));
  for(const r of rows){assert(!bySeries.has(r.seriesId));bySeries.set(r.seriesId,r.meetingId);}
  const nodes=native.grid.nodes.filter(n=>n.type===2 && n.completed);
  assert.deepEqual([...bySeries.keys()].sort(),nodes.map(n=>n.seriesId).sort());
  assert.deepEqual([...bySeries.values()].sort(),fixtures.filter(f=>f.format===3 && !f.forfeit && f.status==='finished')
    .map(f=>String(f.id)).sort());
  assert.equal(edges.digest,native.rawSha256);assert.equal(edges.url,native.url);
  const target=rows.find(r=>r.meetingId==='644768'), edge=one(edges.nodes);
  assert.equal(edge.series,target.seriesId);assert.equal(String(edge.id),target.nodeId);
  const valveRoutes=['win','loss'].map(route=>{
    const n=one(nodes.filter(n=>n.nodeId===String(edge[route])));
    return {route,meetingId:bySeries.get(n.seriesId)};
  });
  assert.equal(pandaEdges.parent,target.meetingId);
  const scheduleRoutes=pandaEdges.links.map(l=>({route:({winner:'win',loser:'loss'})[l.route],meetingId:l.child}));
  assert.deepEqual(scheduleRoutes.map(r=>r.route).sort(),['loss','win']);
  const corroborated=valveRoutes.filter(v=>scheduleRoutes.some(p=>p.route===v.route && p.meetingId===v.meetingId));
  assert(corroborated.length,'No corroborated bracket route');
  const count=routes=>possibleWinners(byId.get(target.meetingId),routes.map(r=>({route:r.route,child:byId.get(r.meetingId)})));
  const possibleWinningSides=count(corroborated);
  assert(possibleWinningSides===1 && count(scheduleRoutes)===1);
  const report={format:'bo3-arlington-playoffs-reconciliation-v1',pins,leagueId:'14417',edition:edition.edition,
    registryObservedAt:registry.observedAt,registryRevisions:registry.revisions.length,nativeMapsReviewed:meta.length,
    fnaticWitnesses:witnesses.fnatic,rows,bo3NodesBound:bySeries.size,
    disclosure:{meetingId:target.meetingId,possibleWinningSides,archiveSha256:edges.digest,
      valveRoutes,scheduleRoutes,corroborated},
    independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main(process.argv.slice(2));
