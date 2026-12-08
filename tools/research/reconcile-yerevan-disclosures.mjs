import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

const sources={
  calendar:['.tools/s3-09-pc2-tier1-2023-r1.json','c2c9334a60e9acfe7eb415fbe1a5875b70155a7726523b74c0f1b6c81e508ac5'],
  archive:['.tools/panel503-s3-09-liquipedia-tier-list-crosscheck.json','45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82']
};
const edgesDigest='924c9680e4b4cd1e66c8caead1ea00f96291ecdeab7ca992cc2bbe83c4c28ef3';

// A later pair constrains the earlier winner only via a verified winner/loser edge.
// Return the number of possibilities, without exporting a winning team or score.
export function possibleWinners(fixture,successors) {
  const teams=fixture.opponents.map(t=>t.id);
  assert(teams.length===2 && new Set(teams).size===2 && teams.every(t=>Number.isSafeInteger(t) && t>0));
  let possible=[...teams];
  for(const {route,child} of successors){
    assert(route==='win' || route==='loss');
    assert(Date.parse(fixture.endAt)<=Date.parse(child.beginAt),'Invalid successor chronology');
    const pair=child.opponents.map(t=>t.id);
    assert(pair.length===2 && new Set(pair).size===2 && pair.every(t=>Number.isSafeInteger(t) && t>0));
    possible=possible.filter(team=>pair.includes(route==='win'?team:teams.find(t=>t!==team)));
  }
  assert(possible.length>0,'Incompatible successor pairs');
  return possible.length;
}

async function review(edges) {
  assert.equal(sha(JSON.stringify(edges)+'\n'),edgesDigest);
  const [calendar,history]=await Promise.all(Object.values(sources).map(([file,digest])=>pinned(file,digest)));
  const edition=calendar.editions.find(e=>e.edition==='6138' && e.leagueId==='15638');
  const old=history.grids.find(g=>new URL(g.url).searchParams.get('league_id')===edition.leagueId);
  assert.equal(edges.url,old.url);
  assert.equal(edges.digest,old.rawSha256,'Different Valve response from the pre-existing archive');
  assert.deepEqual(edges.nodes.filter(n=>n.series!=='0').map(n=>[String(n.id),n.series,n.type]).sort((a,b)=>a[0].localeCompare(b[0])),
    old.grid.nodes.map(n=>[n.nodeId,n.seriesId,n.type]).sort((a,b)=>a[0].localeCompare(b[0])));
  const fixtures=history.dachaSchedule.rows.filter(m=>m.stage===11690);
  assert(fixtures.every(m=>m.status==='finished' && m.forfeit===false));
  const targets=fixtures.filter(m=>m.format===3);
  const finals=fixtures.filter(m=>m.format===5);
  assert.equal(finals.length,1);
  assert.deepEqual(targets.map(m=>String(m.id)).sort(),edition.bo3Ids);
  const [final]=finals;
  const completed=new Map(old.grid.nodes.filter(n=>n.started && n.completed).map(n=>[Number(n.nodeId),n]));
  const native=edges.nodes.filter(n=>completed.has(n.id));
  const byNode=new Map();
  const prior=new Map(edition.review.meetings.map(m=>[m.meetingId,m]));
  const accountsForAllMaps=(f,n)=>{
    const games=f.games.filter(g=>g.status==='finished').sort((a,b)=>a.position-b.position);
    const ids=completed.get(n.id).maps;
    const maps=history.metadata.rows.filter(r=>String(r.leagueid)===edition.leagueId && r.series_id===n.series)
      .sort((a,b)=>Number(a.start_time)-Number(b.start_time));
    return maps.length===games.length && ids.length===maps.length && maps.every((r,i)=>{
      const start=Number(r.start_time)*1000, end=start+r.duration*1000, game=games[i];
      return r.match_id===ids[i] && r.duration>0 && game.position===i+1 && game.forfeit===false &&
        (game.nativeId===null || String(game.nativeId)===r.match_id) &&
        start<Date.parse(game.endAt) && end>Date.parse(game.beginAt);
    });
  };
  for(const f of targets) {
    const ids=prior.get(String(f.id)).candidates;
    if(!ids.length)continue;
    assert.equal(ids.length,1);
    const matches=native.filter(n=>n.series===ids[0] && n.type===2 && accountsForAllMaps(f,n));
    assert.equal(matches.length,1);
    assert(!byNode.has(matches[0].id));
    byNode.set(matches[0].id,f);
  }
  const anchors=[...byNode.keys()];
  const groups=new Set(native.filter(n=>byNode.has(n.id)).map(n=>n.group));
  assert.equal(groups.size,1);
  const played=native.filter(n=>groups.has(n.group));
  assert.equal(played.length,fixtures.length);
  const last=played.filter(n=>n.type===3 && !n.win && !n.loss && accountsForAllMaps(final,n));
  assert.equal(last.length,1);
  byNode.set(last[0].id,final);
  const missingFixtures=targets.filter(f=>!prior.get(String(f.id)).candidates.length);
  const missingNodes=played.filter(n=>n.type===2 && !byNode.has(n.id));
  assert.equal(missingFixtures.length,1);
  assert.equal(missingNodes.length,1);
  byNode.set(missingNodes[0].id,missingFixtures[0]);
  const rows=played.filter(n=>n.type===2).map(n=>{
    const f=byNode.get(n.id);
    const successors=['win','loss'].filter(route=>n[route]).map(route=>({route,child:byNode.get(n[route])}));
    assert(successors.every(s=>s.child),'Missing played successor');
    const count=possibleWinners(f,successors);
    const verified=anchors.includes(n.id);
    return {meetingId:String(f.id),node:n.id,successors:successors.map(s=>({route:s.route,meetingId:String(s.child.id)})),
      possibleWinningSides:count,previousStatus:prior.get(String(f.id)).status,
      nativeBinding:verified?'complete_map_set':'unresolved',seriesId:verified?n.series:null,mapIds:verified?completed.get(n.id).maps:[]};
  }).sort((a,b)=>a.meetingId.localeCompare(b.meetingId));
  const remaining=rows.filter(r=>r.previousStatus!=='previously_seen' && r.possibleWinningSides!==1).length;
  return {format:'bo3-yerevan-disclosure-v1',sources,edgesDigest,edges,priorValveCapture:old.fetchedAt,
    edition:edition.edition,leagueId:edition.leagueId,rows,remainingMaximum:remaining,annualDenominator:calendar.expandedDenominator,
    annualMaximum:calendar.previousMaximum+remaining,independentlyAdmitted:0,registrationPerformed:false};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [output,archive,mode,...rest]=process.argv.slice(2);
  assert(output && !rest.length && (!mode || mode==='--share-exclusions'));
  const edges=archive?JSON.parse(await readFile(archive)).edges:await pinned('.tools/yerevan-neutral-edges.json',edgesDigest);
  const result=await review(edges);
  const bytes=JSON.stringify(result,null,2)+'\n';
  if(mode==='--share-exclusions'){
    assert.equal(await readFile(output,'utf8'),bytes);
    assert(process.env.RESEARCH_DATABASE_URL);
    const rows=result.rows.filter(r=>r.possibleWinningSides===1);
    const local={mapIds:rows.flatMap(r=>r.mapIds),seriesKeys:rows.flatMap(r=>[
      JSON.stringify(['pandascore',r.meetingId]),...(r.seriesId?[JSON.stringify(['opendota',r.seriesId])]:[])])};
    const shared=await combineSeriesExposure(local,{yerevanReview:sha(bytes),valve:edges.digest},process.env.RESEARCH_DATABASE_URL);
    assert(local.mapIds.every(id=>shared.known.mapIds.includes(id)) && local.seriesKeys.every(k=>shared.known.seriesKeys.includes(k)));
    console.log('Verified exclusion revisions',shared.revisions.length);
  }else await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),result.rows.length,result.remainingMaximum,result.annualMaximum);
}
