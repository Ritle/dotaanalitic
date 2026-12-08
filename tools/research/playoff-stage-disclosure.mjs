import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {assessMeeting} from './summer-2021-disclosure.mjs';
import {impact} from './arlington-candidate-disclosure.mjs';
import {remainingPanel} from './riyadh-candidate-disclosure.mjs';
import {pinned} from './research-inputs.mjs';

// Require one whole native series to fit all played game intervals in order.
export function bindFixture(f,groups) {
  const games=f.games;
  assert(games.length>0 && games.every((g,i)=>g.position===i+1 && Date.parse(g.beginAt)<Date.parse(g.endAt)));
  const matches=[...groups].filter(([,maps])=>maps.length===games.length && maps.every((m,i)=>{
    const start=Number(m.start_time)*1000, game=games[i];
    return 2*m.series_type+1===f.format && m.duration>0 && start<Date.parse(game.endAt) && start+m.duration*1000>Date.parse(game.beginAt)
      && (game.nativeId===null || String(game.nativeId)===m.match_id);
  }));
  assert.equal(matches.length,1,'Expected unique full series by game intervals');
  const [seriesId,maps]=matches[0];
  const nativeTeams=maps[0] && [maps[0].radiant_team_id,maps[0].dire_team_id].sort();
  assert(nativeTeams.every(id=>/^[1-9]\d*$/.test(id)) && nativeTeams[0]!==nativeTeams[1]);
  for(const m of maps)assert.deepEqual([m.radiant_team_id,m.dire_team_id].sort(),nativeTeams);
  return {seriesId,mapIds:maps.map(m=>m.match_id),nativeTeams};
}

function participation(fixtures,teams) {
  const played=new Map();
  for(const f of fixtures) for(const id of teams(f)) {
    if(!played.has(id))played.set(id,[]);
    played.get(id).push(f.meetingId);
  }
  const sets=[...played.values()].map(v=>v.sort().join(',')).sort();
  assert.equal(new Set(sets).size,sets.length,'Ambiguous edition team correspondence');
  return sets;
}

export async function reviewPlayoffs(policy,[dir,output,...extra]){
  const {inputs,leagueId,editionId,stageId,format,priorReviews,wholeLeague}=policy;
  assert.equal(typeof wholeLeague,'boolean');
  assert(output && !extra.length,'Expected receipt directory and new report path');
  const data={};
  for(const [key,[name,digest]] of Object.entries(inputs))data[key]=await pinned(join(dir,name),digest);
  const {archive,stage,ledger}=data;
  assert.equal(archive.leagueId,leagueId);
  assert.equal(archive.edition,editionId);
  assert.equal(stage.source.endpoint,`/tournaments/${stageId}/brackets?sort=-id&page=1&per_page=100`);
  const fs=archive.fixtures;
  assert.equal(fs.length,archive.listed);
  const byId=new Map(fs.map(f=>[f.meetingId,f]));
  assert.equal(byId.size,fs.length);
  assert.deepEqual(stage.rows.map(f=>f.meetingId).sort(),[...byId.keys()].sort());
  const groups=Map.groupBy(archive.maps,m=>m.series_id);
  for(const maps of groups.values())maps.sort((a,b)=>a.start_time-b.start_time);
  const bindings=new Map(),edges=new Map(fs.map(f=>[f.meetingId,[]]));
  for(const row of stage.rows){
    const f=byId.get(row.meetingId);
    assert.deepEqual([f.stage,f.format,f.status,f.forfeit,f.beginAt,f.endAt],[row.stage,row.format,row.status,row.forfeit,row.begin,row.end]);
    assert(f.stage===stageId && f.status==='finished' && !f.forfeit);
    assert.deepEqual(f.opponents.map(String).sort(),row.opponents.toSorted());
    const b=bindFixture(f,groups);
    const infos=archive.series.filter(s=>s.seriesId===b.seriesId);
    assert.equal(infos.length,1);
    assert.deepEqual(infos[0].maps,b.mapIds);
    bindings.set(f.meetingId,b);
    for(const e of row.previous){
      const route=({winner:'win',loser:'loss'})[e.type];
      assert(route && edges.has(e.id) && e.id!==row.meetingId);
      edges.get(e.id).push({route,id:row.meetingId});
    }
  }
  assert.equal(new Set([...bindings.values()].map(b=>b.seriesId)).size,fs.length);
  if(wholeLeague)assert.equal(groups.size,fs.length);
  assert.deepEqual(participation(fs,f=>f.opponents),participation(fs,f=>bindings.get(f.meetingId).nativeTeams));
  const remaining=remainingPanel(data.panel.rows,priorReviews.map(key=>data[key]));
  const edition=remaining.filter(r=>r.leagueId===archive.leagueId);
  const years=new Set(edition.map(r=>r.year));
  assert.equal(years.size,1,'Expected one calendar year for this edition');
  assert.deepEqual(edition.map(r=>r.meetingId).sort(),fs.filter(f=>f.format===3).map(f=>f.meetingId).sort());
  const fixture=(id,native)=>{const f=byId.get(id);const teams=native?bindings.get(id).nativeTeams:f.opponents;
    return {meetingId:id,beginAt:f.beginAt,endAt:f.endAt,opponents:teams.map(team=>({id:Number(team)}))};};
  const rows=edition.filter(r=>r.possible).map(({meetingId})=>{
    const {seriesId,mapIds}=bindings.get(meetingId);
    const assess=native=>assessMeeting(fixture(meetingId,native),edges.get(meetingId).map(e=>({route:e.route,child:fixture(e.id,native)})));
    const evidence=assess(false);
    assert.deepEqual(evidence,assess(true));
    const directHit=ledger.hits.pandaScoreMeetingIds.includes(meetingId)||ledger.hits.openDotaSeriesIds.includes(seriesId)||mapIds.some(id=>ledger.hits.mapIds.includes(id));
    return {meetingId,seriesId,mapIds,directHit,...evidence};
  });
  const inventory={mapIds:rows.flatMap(r=>r.mapIds),openDotaSeriesIds:rows.map(r=>r.seriesId),pandaScoreMeetingIds:rows.map(r=>r.meetingId)};
  for(const [key,ids] of Object.entries(inventory)){
    assert.equal(new Set(ids).size,ids.length);
    assert.deepEqual(ids.toSorted(),ledger.ids[key].toSorted());
    assert(ledger.hits[key].every(id=>ids.includes(id)));
  }
  const excluded=rows.filter(r=>r.directHit || r.possibleWinningSides===1).map(r=>r.meetingId);
  const report={format,inputs,leagueId:archive.leagueId,edition:archive.edition,stage:String(stageId),
    sources:{...archive.sources,bracket:stage.source},registryObservedAt:ledger.observedAt,registryRevisionCount:ledger.revisions.length,
    nativeSeriesLists:archive.series.length,nativeNodes:archive.nodeCount,rows,coverage:{edition:impact(edition,excluded),
      year:impact(remaining.filter(r=>years.has(r.year)),excluded),total:impact(remaining,excluded)},independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
