// Replays this stage only. Results describe bracket evidence, not pre-match features.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const bytes=await readFile(process.argv[2]);
const revision=sha(bytes);
assert.equal(revision,'e793d42d8e30b298cde48de43e386a0b779379db5fce042d06c734dbdf846460');
const packet=JSON.parse(bytes);
function decode(source,url){
  assert.equal(source.url,url);
  assert.equal(sha(source.raw),source.sha256);
  return JSON.parse(source.raw);
}
const stage=decode(packet.tournament,'https://api.pandascore.co/tournaments/22217');
const matches=decode(packet.meetings,'https://api.pandascore.co/tournaments/22217/matches?sort=id&per_page=100&page=1');
assert.equal(stage.id,22217);
assert.equal(stage.videogame.slug,'dota-2');
assert.equal(matches.length,Number(packet.meetings.total));
assert(!packet.meetings.link?.includes('rel="next"'));
assert.equal(new Set(matches.map(m=>m.id)).size,matches.length);
assert(matches.every(m=>m.tournament_id===stage.id && ['finished','canceled'].includes(m.status)));
const finished=matches.filter(m=>m.status==='finished');
const nativeNames=new Map();
for(const profile of packet.profiles){
  assert.equal(sha(profile.rawBody),profile.source.payloadSha256);
  const team=JSON.parse(profile.rawBody);
  assert.equal(profile.source.endpoint,'/teams/'+team.team_id);
  assert(!nativeNames.has(team.team_id));
  nativeNames.set(team.team_id,team.name);
}
const day=time=>new Date(time).toISOString().slice(0,10);
function pair(names){
  assert.equal(names.length,2);
  assert(names.every(name=>typeof name==='string' && name.trim()));
  const normalized=names.map(name=>name.trim().toLowerCase()).sort();
  assert.notEqual(normalized[0],normalized[1]);
  return JSON.stringify(normalized);
}
const leagues=packet.grids.map((source,i)=>{
  const id=[20250,20389][i];
  const grid=decode(source,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+id+'&delay_seconds=0');
  assert.equal(grid.info.league_id,id);
  const rows=grid.series_infos.filter(s=>s.start_time*1000>=Date.parse(stage.begin_at) && s.start_time*1000<Date.parse(stage.end_at));
  const mapIds=rows.flatMap(s=>s.match_ids);
  assert.equal(new Set(mapIds).size,mapIds.length);
  const groups=new Map(finished.map(m=>[m.id,[]]));
  const unresolved=[];
  for(const s of rows){
    const teams=pair([nativeNames.get(s.team_id_1),nativeNames.get(s.team_id_2)]);
    const candidates=finished.filter(m=>day(m.begin_at)===day(s.start_time*1000) && pair(m.opponents.map(t=>t.opponent.name))===teams);
    if(candidates.length===1)groups.get(candidates[0].id).push(s);
    else unresolved.push(s.series_id);
  }
  const meetings=finished.map(m=>{
    const segments=groups.get(m.id).sort((a,b)=>a.start_time-b.start_time);
    const played=m.games.filter(g=>g.status==='finished' && !g.forfeit).length;
    const nativeMaps=segments.flatMap(s=>s.match_ids);
    return {matchId:m.id,teams:m.opponents.map(o=>o.opponent.name),beginAt:m.begin_at,played,
      nativeSegments:segments.map(s=>s.series_id),nativeMaps,
      nativeTeams:segments.length?[segments[0].team_id_1,segments[0].team_id_2]:[],
      startDeltaSeconds:segments.length?segments[0].start_time-Date.parse(m.begin_at)/1000:null,
      sameMapCount:played>0 && played===nativeMaps.length};
  });
  return {leagueId:id,catalogueName:grid.info.name,nativeDeclaredEnd:new Date(grid.info.end_timestamp*1000).toISOString(),
    totalNativeSeries:grid.series_infos.length,inWindowSeries:rows.length,inWindowMaps:mapIds.length,unresolved,
    coveredMeetings:meetings.filter(m=>m.sameMapCount).length,meetings};
});
assert.deepEqual(leagues.map(l=>[l.coveredMeetings,l.inWindowSeries,l.inWindowMaps,l.unresolved.length]),[[0,0,0,0],[6,7,14,0]]);
assert.deepEqual(leagues[1].meetings.find(m=>m.matchId===1749265).nativeSegments,[1155632,1155683]);
const sources=[packet.tournament,packet.meetings,...packet.grids].map(({url,fetchedAt,sha256})=>({url,fetchedAt,sha256}));
console.log(JSON.stringify({format:'blast-qualifier-bracket-review-v1',revision,sources,
  stage:{id:stage.id,name:stage.serie.full_name,from:stage.begin_at,until:stage.end_at},
  teamSources:packet.profiles.map(p=>({id:p.data.team_id,name:p.data.name,fetchedAt:p.source.fetchedAt,sha256:p.source.payloadSha256})),
  canceled:matches.filter(m=>m.status==='canceled').map(m=>m.id),leagues},null,2));
