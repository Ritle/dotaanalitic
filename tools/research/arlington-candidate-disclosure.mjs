import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned} from './research-inputs.mjs';
import {possibleWinners} from './reconcile-yerevan-disclosures.mjs';

const sources = {
  schedule:'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d',
  archive:'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  annual:'2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223',
  previous:'6e3e9dedaa7486f25b51aeb87d6943ab7f5695c8416aa9c8da9d702829d5e2f9',
  panel:'c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593',
  routes:'f2f10d7f8b3d873fd7615963b4aaf6580b71e887d9f7af94a783c0de90858214',
  ledger:'37a425438fe44283e90886cfbe3eb3e6ca673df3aae026148206c516d28c9c9d',
};
const one=values=>{assert.equal(values.length,1);return values[0];};

// Keep routes disputed by either provider out of the participant constraint.
export function assessRoutes(fixture,fixtures,valve,panda) {
  const confirmed=[],differences=[];
  for(const collection of [valve,panda]){
    assert(collection.every(e=>['win','loss'].includes(e.route) && fixtures.has(e.child)));
    assert.equal(new Set(collection.map(e=>e.route)).size,collection.length,'Repeated route');
  }
  for(const route of ['win','loss']){
    const v=valve.find(e=>e.route===route)?.child??null;
    const p=panda.find(e=>e.route===route)?.child??null;
    if(v!==p)differences.push({route,valveChild:v,pandaChild:p});
    else if(v!==null)confirmed.push({route,child:v});
  }
  const possibleWinningSides=possibleWinners(fixture,confirmed.map(e=>({route:e.route,child:fixtures.get(e.child)})));
  return {confirmed,differences,possibleWinningSides};
}

export function impact(panelRows,excluded) {
  const unique=new Set(panelRows.map(r=>r.meetingId));
  assert(unique.size===panelRows.length && excluded.every(id=>unique.has(id)),'Panel ID mismatch');
  const removed=new Set(excluded);
  const before=panelRows.filter(r=>r.possible);
  const removedIds=before.filter(r=>removed.has(r.meetingId)).map(r=>r.meetingId).sort();
  const denominator=panelRows.length, maximum=before.length-removedIds.length, required=Math.ceil(4*denominator/5);
  return {denominator,previousMaximum:before.length,removedIds,maximum,required,gap:Math.max(0,required-maximum)};
}

async function main([scheduleFile,archiveFile,dir,output,...rest]) {
  assert(output && !rest.length,'Expected schedule, native archive, receipt directory and a new output file');
  const files={schedule:scheduleFile,archive:archiveFile,annual:'docs/evidence/s3-09-bo3-2022-review.json',
    previous:dir+'/s3-09-pc2-arlington22-playoffs-r1.json',panel:dir+'/s3-09-pc2-historical-union-2020-2024-r1.json',
    routes:dir+'/arl12-routes.json',ledger:dir+'/arl12-ledger.json'};
  const [schedule,archive,annual,previous,panel,routes,ledger]=await Promise.all(Object.entries(files).map(([k,f])=>pinned(f,sources[k])));
  const league='14417', edition='4910', stage=8676;
  const old=one(annual.editions.filter(e=>e.leagueId===league && e.edition===edition));
  const candidates=old.matches.filter(m=>m.status==='schedule_bound');
  const source=one(schedule.base.sources.filter(s=>s.source.leagueId===league && s.source.edition===edition)).source;
  const fixtures=new Map(source.meetings.rows.filter(m=>m.stage===stage && m.status==='finished' && !m.forfeit).map(m=>[String(m.id),m]));
  assert.deepEqual([...fixtures.keys()].sort(),routes.panda.meetingIds.toSorted());
  const archiveGrid=one(archive.grids.filter(s=>new URL(s.url).searchParams.get('league_id')===league));
  assert.equal(archiveGrid.rawSha256,routes.valve.digest);
  assert.equal(archiveGrid.url,routes.valve.url);
  const bySeries=new Map(old.matches.filter(m=>m.candidates.length===1).map(m=>[m.candidates[0],m.meetingId]));
  for(const r of previous.rows){assert(!bySeries.has(r.seriesId));bySeries.set(r.seriesId,r.meetingId);}
  const nodes=archiveGrid.grid.nodes.filter(n=>n.type===2 && n.started && n.completed);
  assert.deepEqual(nodes.map(n=>n.seriesId).sort(),[...bySeries.keys()].sort());
  assert.deepEqual([...bySeries.values()].sort(),[...fixtures].filter(([,f])=>f.format===3).map(([id])=>id).sort());
  const byNode=new Map(nodes.map(n=>[n.nodeId,bySeries.get(n.seriesId)]));
  assert.deepEqual(routes.valve.nodes.map(n=>n.series).sort(),candidates.map(r=>r.seriesId).sort());
  assert(routes.panda.links.every(e=>candidates.some(r=>r.meetingId===e.parent)));
  assert.deepEqual(ledger.ids.pandaScoreMeetingIds.toSorted(),candidates.map(m=>m.meetingId).sort());
  assert.deepEqual(ledger.ids.openDotaSeriesIds.toSorted(),candidates.map(m=>m.seriesId).sort());
  const rows=candidates.map(({meetingId,seriesId,firstMap})=>{
    const f=fixtures.get(meetingId), n=one(nodes.filter(n=>n.seriesId===seriesId));
    const maps=archive.metadata.rows.filter(m=>String(m.leagueid)===league && m.series_id===seriesId)
      .sort((a,b)=>Number(a.start_time)-Number(b.start_time)).map(m=>m.match_id);
    assert.deepEqual(maps,n.maps);
    assert.deepEqual(one(archiveGrid.grid.infos.filter(i=>i.seriesId===seriesId)).maps,maps);
    assert.equal(maps[0],firstMap);
    assert.equal(maps.length,f.games.filter(g=>g.status==='finished' && !g.forfeit).length);
    const edges=one(routes.valve.nodes.filter(e=>e.id===n.nodeId && e.series===seriesId));
    const valve=['win','loss'].filter(route=>edges[route]!=='0').map(route=>({route,child:byNode.get(edges[route])}));
    const panda=routes.panda.links.filter(e=>e.parent===meetingId).map(e=>({route:({winner:'win',loser:'loss'})[e.route],child:e.child}));
    const directHit=ledger.hits.pandaScoreMeetingIds.includes(meetingId) || ledger.hits.openDotaSeriesIds.includes(seriesId)
      || maps.some(id=>ledger.hits.mapIds.includes(id));
    return {meetingId,seriesId,nodeId:n.nodeId,mapIds:maps,directHit,...assessRoutes(f,fixtures,valve,panda)};
  });
  assert.deepEqual(rows.flatMap(r=>r.mapIds).sort(),ledger.ids.mapIds.toSorted());
  const excluded=rows.filter(r=>r.directHit || r.possibleWinningSides===1).map(r=>r.meetingId);
  const total=impact(panel.rows,excluded);assert.equal(total.previousMaximum,panel.total.maximum);
  const report={format:'bo3-arlington-candidate-disclosure-v1',sources,edition,leagueId:league,stage,rows,
    registryObservedAt:ledger.observedAt,registryRevisionCount:ledger.revisions.length,
    coverage:{edition:impact(panel.rows.filter(r=>r.leagueId===league),excluded),
      year:impact(panel.rows.filter(r=>r.year===2022),excluded),total},independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main(process.argv.slice(2));
