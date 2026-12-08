import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {assessRoutes, impact} from './arlington-candidate-disclosure.mjs';
import {pinned} from './research-inputs.mjs';

const pins={
  schedule:'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d',
  archive:'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  annual:'2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223',
  playIn:'7ace0c5569cbd6f1085e7e09816d61be54cec6e952da4a42131a4d6925f73aa2',
  panel:'c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593',
  arlington:'a2ac8f64c08481b678fffed64e9c3288899f1642c2dbbe8d54dc2ef4d98a9d47',
  routes:'3aeb393c2654570484287467ed9121a4dc5cd6d5b91b2b60330efae89c2dc68f',
  ledger:'79edc99305a122df5e896d8476bd1f44434a3ef66dc27f1551db6e3c9fc1c020',
};
const one=xs=>{assert.equal(xs.length,1);return xs[0];};
const advancementRule={publishedOn:'2022-03-01',rule:'only_the_winner_of_each_play_in_advances_to_lower_bracket',
  sources:['https://estnn.com/dota-2-gamers-galaxy-invitational-series-dubai-2022/',
    'https://europeangaming.eu/portal/latest-news/2022/03/01/110123/everything-you-need-to-know-as-the-international-stars-clash-at-the-gamers-galaxy-dota-2-invitational-series-dubai-2022-starting-march-2nd/']};

// Under the published single-elimination rule, compare both teams to the full next stage.
export function advancement(fixture,playoffs){
  const teams=fixture.opponents.map(t=>t.id);
  assert(teams.length===2 && new Set(teams).size===2 && teams.every(t=>Number.isSafeInteger(t)&&t>0));
  assert(playoffs.length && new Set(playoffs.map(f=>f.id)).size===playoffs.length);
  const appearances=teams.map(id=>playoffs.filter(f=>{
    assert(f.stage!==fixture.stage && Date.parse(f.beginAt)>=Date.parse(fixture.endAt),'Invalid stage chronology');
    const pair=f.opponents.map(t=>t.id);
    assert(pair.length===2 && new Set(pair).size===2 && pair.every(t=>Number.isSafeInteger(t)&&t>0));
    return pair.includes(id);
  }).map(f=>String(f.id)));
  const qualified=appearances.filter(ids=>ids.length);
  assert.equal(qualified.length,1,'Next-stage membership does not establish one qualifying team');
  return {possibleWinningSides:1,playoffMeetingIds:qualified[0],basis:'published_rule_and_complete_playoff_field'};
}

async function main([schedulePath,archivePath,dir,output,...rest]){
  assert(output && !rest.length,'Expected archived schedule, native archive, receipt directory and new output');
  const paths={schedule:schedulePath,archive:archivePath,annual:'docs/evidence/s3-09-bo3-2022-review.json',
    playIn:dir+'/s3-09-pc2-dubai22-playin-r1.json',panel:dir+'/s3-09-pc2-historical-union-2020-2024-r1.json',
    arlington:dir+'/s3-09-pc2-arlington22-disclosure-r1.json',routes:dir+'/dub6-routes.json',ledger:dir+'/dub6-ledger.json'};
  const [schedule,archive,annual,playIn,panel,arlington,routes,ledger]=await Promise.all(
    Object.entries(paths).map(([k,f])=>pinned(f,pins[k])));
  const leagueId='13994',edition='4435';
  const source=one(schedule.base.sources.filter(s=>s.source.leagueId===leagueId && s.source.edition===edition)).source;
  const fixtures=new Map();
  for(const stage of [7664,7665]){
    const scheduled=source.meetings.rows.filter(f=>f.stage===stage);
    const page=one(routes.pages.filter(p=>p.stage===stage));
    assert.deepEqual(scheduled.map(f=>String(f.id)).sort(),page.meetingIds.toSorted());
    for(const f of scheduled){
      assert(f.status==='finished' && !f.forfeit && !fixtures.has(String(f.id)));
      fixtures.set(String(f.id),f);
    }
  }
  const grid=one(archive.grids.filter(g=>new URL(g.url).searchParams.get('league_id')===leagueId));
  assert.equal(routes.valve.digest,grid.rawSha256);assert.equal(routes.valve.url,grid.url);
  const annualRows=one(annual.editions.filter(e=>e.leagueId===leagueId && e.edition===edition)).matches;
  const bySeries=new Map(annualRows.filter(r=>r.candidates.length===1).map(r=>[r.candidates[0],r.meetingId]));
  assert(!bySeries.has(playIn.seriesId));bySeries.set(playIn.seriesId,playIn.meetingId);
  const playoffs=[...fixtures.values()].filter(f=>f.stage===7665);
  const final=one(playoffs.filter(f=>f.format===5));
  const finalNode=one(grid.grid.nodes.filter(n=>n.type===3 && n.started && n.completed));
  bySeries.set(finalNode.seriesId,String(final.id));
  const mapped=new Map(), byNode=new Map();
  for(const edge of routes.valve.nodes){
    const n=one(grid.grid.nodes.filter(n=>n.nodeId===edge.id && n.seriesId===edge.series && n.type===edge.type && n.started && n.completed));
    const mid=bySeries.get(n.seriesId), f=fixtures.get(mid);
    assert(f && !mapped.has(mid) && !byNode.has(n.nodeId));
    const maps=archive.metadata.rows.filter(m=>String(m.leagueid)===leagueId && m.series_id===n.seriesId)
      .sort((a,b)=>Number(a.start_time)-Number(b.start_time));
    assert.deepEqual(maps.map(m=>m.match_id),n.maps);
    assert.deepEqual(one(grid.grid.infos.filter(i=>i.seriesId===n.seriesId)).maps,n.maps);
    const games=f.games.filter(g=>g.status==='finished' && !g.forfeit).sort((a,b)=>a.position-b.position);
    assert.equal(games.length,maps.length);
    if(n===finalNode)assert(maps.every((m,i)=>games[i].position===i+1 && Number(m.start_time)*1000<Date.parse(games[i].endAt)
      && (Number(m.start_time)+m.duration)*1000>Date.parse(games[i].beginAt) && (!games[i].nativeId || String(games[i].nativeId)===m.match_id)));
    mapped.set(mid,{edge,n});byNode.set(n.nodeId,mid);
  }
  assert.deepEqual([...mapped.keys()].sort(),[...fixtures.keys()].sort());
  const candidates=annualRows.filter(r=>r.status==='schedule_bound');
  assert.deepEqual(candidates.map(r=>r.meetingId).sort(),playIn.originalCandidates.toSorted());
  const rows=candidates.map(({meetingId,seriesId,firstMap})=>{
    const f=fixtures.get(meetingId), {edge,n}=mapped.get(meetingId);
    assert.equal(n.seriesId,seriesId);assert.equal(n.maps[0],firstMap);
    const raw=['win','loss'].filter(route=>edge[route]!=='0').map(route=>({route,nodeId:edge[route]}));
    const valve=raw.filter(r=>byNode.has(r.nodeId)).map(r=>({route:r.route,child:byNode.get(r.nodeId)}));
    const unmapped=raw.filter(r=>!byNode.has(r.nodeId));
    const panda=routes.pages.flatMap(p=>p.links).filter(l=>l.parent===meetingId)
      .map(e=>({route:({winner:'win',loser:'loss'})[e.route],child:e.child}));
    const assessed=assessRoutes(f,fixtures,valve,panda);
    const qualification=f.stage===7664?advancement(f,playoffs):null;
    const directHit=ledger.hits.pandaScoreMeetingIds.includes(meetingId)||ledger.hits.openDotaSeriesIds.includes(seriesId)
      ||n.maps.some(id=>ledger.hits.mapIds.includes(id));
    return {meetingId,seriesId,nodeId:n.nodeId,stage:f.stage,mapIds:n.maps,directHit,unmappedValveRoutes:unmapped,
      agreedRoutes:assessed,qualification,excluded:directHit || assessed.possibleWinningSides===1 || qualification?.possibleWinningSides===1};
  });
  for(const [key,ids] of Object.entries({pandaScoreMeetingIds:rows.map(r=>r.meetingId),
    openDotaSeriesIds:rows.map(r=>r.seriesId),mapIds:rows.flatMap(r=>r.mapIds)})){
    assert.equal(ids.length,new Set(ids).size);assert.deepEqual(ids.sort(),ledger.ids[key].toSorted());
  }
  const prior=new Set(arlington.coverage.total.removedIds);
  const base=panel.rows.map(r=>({...r,possible:r.possible && !prior.has(r.meetingId)}));
  const excluded=rows.filter(r=>r.excluded).map(r=>r.meetingId);
  const year=impact(base.filter(r=>r.year===2022),excluded),total=impact(base,excluded);
  assert.equal(year.previousMaximum,arlington.coverage.year.maximum);assert.equal(total.previousMaximum,arlington.coverage.total.maximum);
  const report={format:'bo3-dubai-candidate-disclosure-v1',pins,leagueId,edition,advancementRule,rows,
    registryObservedAt:ledger.observedAt,registryRevisionCount:ledger.revisions.length,
    additionalSearchExposure:{reason:'result_snippets_during_format_lookup',playInMeetingIds:[playIn.meetingId,...rows.filter(r=>r.stage===7664).map(r=>r.meetingId)],
      finalOutsideBo3:{meetingId:String(final.id),seriesId:finalNode.seriesId,format:final.format}},
    coverage:{edition:impact(base.filter(r=>r.leagueId===leagueId),excluded),year,total},independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main(process.argv.slice(2));
