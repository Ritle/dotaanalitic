import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {assessRoutes, impact} from './arlington-candidate-disclosure.mjs';
import {pinned} from './research-inputs.mjs';

const sources = {
  schedule:'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d',
  archive:'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  annual:'2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223',
  panel:'c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593',
  arlington:'a2ac8f64c08481b678fffed64e9c3288899f1642c2dbbe8d54dc2ef4d98a9d47',
  dubai:'2378970ebe19bd89d3e422079dc471cdff561ab8a39a2dd68056fc1db763540d',
  routes:'0b1b2bcecec82d740f42a731ccc2b34728d2b1a94c741f20bd05cc8c52ce8b60',
  ledger:'840db7b59f25a34dc0f9a787fd9323ea4478eae3f4b775c912b078aa5a1c337e',
};

function only(values) {
  assert.equal(values.length,1,'Expected a unique archived record');
  return values[0];
}

// Replay previous exclusions in order, against the same immutable panel.
export function remainingPanel(rows, reviews) {
  let remaining=rows;
  for(const {coverage:{total}} of reviews) {
    assert.deepEqual(impact(remaining,total.removedIds),total,'Earlier coverage does not match panel');
    const excluded=new Set(total.removedIds);
    remaining=remaining.map(row=>excluded.has(row.meetingId)?{...row,possible:false}:row);
  }
  return remaining;
}

async function main([scheduleFile,archiveFile,dir,output,...rest]) {
  assert(output && !rest.length,'Expected schedule, native archive, receipt directory and a new output file');
  const files={schedule:scheduleFile,archive:archiveFile,annual:'docs/evidence/s3-09-bo3-2022-review.json',
    panel:dir+'/s3-09-pc2-historical-union-2020-2024-r1.json',arlington:dir+'/s3-09-pc2-arlington22-disclosure-r1.json',
    dubai:dir+'/s3-09-pc2-dubai22-disclosure-r1.json',routes:dir+'/ry2-routes.json',ledger:dir+'/ry2-ledger.json'};
  const [schedule,archive,annual,panel,arlington,dubai,routes,ledger]=await Promise.all(
    Object.entries(files).map(([name,file])=>pinned(file,sources[name])));
  const leagueId='14391', edition='4857', stage=8505;
  const old=only(annual.editions.filter(e=>e.leagueId===leagueId && e.edition===edition));
  const source=only(schedule.base.sources.filter(s=>s.source.leagueId===leagueId && s.source.edition===edition)).source;
  const fixtures=new Map(source.meetings.rows.filter(m=>m.stage===stage && m.format===3 && m.status==='finished' && !m.forfeit).map(m=>[String(m.id),m]));
  assert.equal(routes.panda.stage,stage);
  assert.deepEqual([...fixtures.keys()].sort(),old.matches.map(m=>m.meetingId).sort());
  assert.deepEqual([...fixtures.keys()].sort(),routes.panda.meetingIds.toSorted());
  const grid=only(archive.grids.filter(s=>new URL(s.url).searchParams.get('league_id')===leagueId));
  assert.equal(grid.url,routes.valve.url);
  assert.equal(grid.rawSha256,routes.valve.digest);
  const nodes=grid.grid.nodes.filter(n=>n.type===2 && n.started && n.completed);
  const byNode=new Map();
  for(const match of old.matches) {
    const series=only(match.candidates);
    const node=only(nodes.filter(n=>n.seriesId===series));
    only(routes.valve.nodes.filter(n=>n.id===node.nodeId && n.series===series));
    assert(!byNode.has(node.nodeId));
    byNode.set(node.nodeId,match.meetingId);
  }
  assert.equal(byNode.size,nodes.length);
  assert.equal(byNode.size,routes.valve.nodes.length);
  const remaining=remainingPanel(panel.rows,[arlington,dubai]);
  const candidates=old.matches.filter(m=>m.status==='schedule_bound');
  const editionRows=remaining.filter(r=>r.leagueId===leagueId);
  assert.deepEqual(editionRows.filter(r=>r.possible).map(r=>r.meetingId).sort(),candidates.map(m=>m.meetingId).sort());
  const rows=candidates.map(({meetingId,seriesId,firstMap})=>{
    const f=fixtures.get(meetingId);
    const n=only(nodes.filter(n=>n.seriesId===seriesId && byNode.get(n.nodeId)===meetingId));
    const mapIds=archive.metadata.rows.filter(m=>String(m.leagueid)===leagueId && m.series_id===seriesId)
      .sort((a,b)=>Number(a.start_time)-Number(b.start_time)).map(m=>m.match_id);
    assert.deepEqual(mapIds,n.maps);
    assert.deepEqual(mapIds,only(grid.grid.infos.filter(i=>i.seriesId===seriesId)).maps);
    assert.equal(mapIds[0],firstMap);
    assert.equal(mapIds.length,f.games.filter(g=>g.status==='finished' && !g.forfeit).length);
    const edge=only(routes.valve.nodes.filter(v=>v.id===n.nodeId));
    const valve=['win','loss'].filter(route=>edge[route]!=='0').map(route=>({route,child:byNode.get(edge[route])}));
    const panda=routes.panda.links.filter(e=>e.parent===meetingId).map(e=>({route:({winner:'win',loser:'loss'})[e.route],child:e.child}));
    const directHit=ledger.hits.pandaScoreMeetingIds.includes(meetingId) || ledger.hits.openDotaSeriesIds.includes(seriesId)
      || mapIds.some(id=>ledger.hits.mapIds.includes(id));
    return {meetingId,seriesId,nodeId:n.nodeId,mapIds,directHit,agreedRoutes:assessRoutes(f,fixtures,valve,panda)};
  });
  const inventory={pandaScoreMeetingIds:rows.map(r=>r.meetingId),openDotaSeriesIds:rows.map(r=>r.seriesId),mapIds:rows.flatMap(r=>r.mapIds)};
  for(const [key,ids] of Object.entries(inventory)) {
    assert.equal(ids.length,new Set(ids).size);
    assert.deepEqual(ids.toSorted(),ledger.ids[key].toSorted());
  }
  const excluded=rows.filter(r=>r.directHit || r.agreedRoutes.possibleWinningSides===1).map(r=>r.meetingId);
  const report={format:'bo3-riyadh-candidate-disclosure-v1',sources,edition,leagueId,stage,rows,
    registryObservedAt:ledger.observedAt,registryRevisionCount:ledger.revisions.length,
    coverage:{edition:impact(editionRows,excluded),year:impact(remaining.filter(r=>r.year===2022),excluded),total:impact(remaining,excluded)},
    independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main(process.argv.slice(2));
