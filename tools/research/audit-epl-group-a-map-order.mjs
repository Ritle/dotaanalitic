import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {leagueRosterOriginal,verifyValveMapParticipants} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {pinned,sha} from './research-inputs.mjs';
import {discoverUnbracketedSeries,unbracketedSeries} from './dl30-playoff-bracket-binding.mjs';

const stageAudit=new URL('../../docs/evidence/bo3-stage-source-audit-20261208.json',import.meta.url);
const auditSha='f7386ac2a71acb1c1d2dbb8286128542890ada4d06b379afb65c6ca3274188c2';
const protocolSha='f609e1a534060f52a770a6cfea16507123ee72e452fcc9371e92f8a344fc44a1';
const league='19944',stage='22590',fixture='1859677';
const iso=ms=>new Date(ms).toISOString();
function one(rows,message){assert.equal(rows.length,1,message);return rows[0];}

// Retrospective order check for one already identified BO3. No scores or winners are inputs.
export function auditPositions(games,listedIds,maps){
  assert([2,3].includes(games.length) && listedIds.length===games.length && maps.length===games.length,'map count');
  assert.equal(new Set(listedIds).size,listedIds.length,'duplicate listed ID');
  const windows=games.toSorted((a,b)=>a.position-b.position);
  const ordered=[];
  for(const [i,game] of windows.entries()){
    const begin=Date.parse(game.begin),end=Date.parse(game.end);
    assert(game.position===i+1 && begin<end && (!i || Date.parse(windows[i-1].end)<=begin),'provider window');
    const map=one(maps.filter(m=>m.start<end && begin<m.end),'ambiguous or missing overlap');
    assert(map.start<map.end && (!i || Date.parse(ordered[i-1].end)<=map.start),'native window');
    assert.equal(map.id,listedIds[i],'Valve series list disagrees');
    assert.equal(map.seriesGame,i,'Valve map position disagrees');
    ordered.push({position:game.position,mapId:map.id,valveSeriesGame:map.seriesGame,radiantTeamId:map.radiantTeamId,direTeamId:map.direTeamId,start:iso(map.start),end:iso(map.end),
      durationSeconds:(map.end-map.start)/1000,pandaStart:game.begin,pandaEnd:game.end,overlapSeconds:(Math.min(end,map.end)-Math.max(begin,map.start))/1000});
  }
  return ordered;
}

export async function replayEplMapOrder(dir){
  const audit=await pinned(stageAudit,auditSha);
  const group=one(audit.stages.filter(s=>s.stage===stage),'stage');
  const receipt=key=>{const r=audit.privateInputs[key];return pinned(join(dir,r.file),r.fileSha256);};
  const [panda,valve,od,protocols]=await Promise.all([receipt('stage-'+stage),receipt('graph-'+league),receipt('times-'+league),
    pinned(join(dir,'epl-group-a-map-protocols-'+protocolSha+'.json'),protocolSha)]);
  const meeting=one(panda.rows.filter(m=>m.id===fixture && m.edition===group.edition),'fixture');
  const anchor=one(group.evidence.retrospectiveMapIdentityCheck.proof.filter(p=>p.fixture===fixture),'first map identity');
  assert.deepEqual(anchor.teams.map(t=>t.team),meeting.teams);
  assert.deepEqual(anchor.teams.map(t=>[t.radiantMatches,t.direMatches]),[[5,0],[0,5]]);
  const graph=JSON.parse(valve.body);
  assert.equal(valve.source.url,leagueRosterOriginal(league));
  assert.equal(sha(valve.body),group.evidence.decodedSha256);
  assert.equal(String(graph.info.league_id),league);
  assert.deepEqual(graph.node_groups,[]);
  const pair=anchor.nativeTeams.toSorted();
  const samePair=graph.series_infos.filter(s=>s.series_type===1 &&
    [s.team_id_1,s.team_id_2].map(String).sort().join('/')===pair.join('/'));
  const series=one(samePair.filter(s=>s.match_ids.map(String).includes(anchor.map)),'anchored BO3');
  const first=one(meeting.games.filter(g=>g.position===1),'opening provider game');
  const discovered=discoverUnbracketedSeries(unbracketedSeries(graph.series_infos),pair,
    {position:1,begin_at:first.begin,end_at:first.end},{rows:od.rows,fetchedAt:od.source.fetchedAt},league);
  assert.equal(discovered.node?.seriesId,String(series.series_id),'automatic opening discovery');
  assert.equal(discovered.opening.match,anchor.map,'discovery disagrees with participant evidence');
  const ids=series.match_ids.map(String);
  assert.equal(ids[0],anchor.map);
  assert.equal(protocols.length,ids.length);
  assert.equal(od.source.endpoint,'/leagues/'+league+'/matches');
  const maps=ids.map(id=>{
    one(graph.series_infos.filter(s=>s.match_ids.map(String).includes(id)),'multiple series claim map');
    const row=one(od.rows.filter(m=>m.match===id && m.league===league),'OpenDota map');
    const r=one(protocols.filter(m=>m.match===id),'Valve protocol');
    const bytes=Buffer.from(r.body,'base64');
    assert.equal(sha(bytes),r.source.payloadSha256);
    const m=verifyValveMapParticipants({bytes,encoding:r.encoding,fetchedAt:r.source.fetchedAt,sourceUrl:r.source.url},league,id);
    if(id===anchor.map){
      assert.equal(r.source.payloadSha256,anchor.valveSource.payloadSha256,'identity anchor changed');
      assert.deepEqual([m.radiantTeamId,m.direTeamId],anchor.nativeTeams,'identity anchor sides changed');
    }
    const raw=JSON.parse(r.encoding==='gzip'?gunzipSync(bytes,{maxOutputLength:4*1024*1024}):bytes);
    assert.deepEqual([row.radiant,row.dire],[m.radiantTeamId,m.direTeamId]);
    assert.deepEqual([row.radiant,row.dire].sort(),pair);
    const start=Date.parse(m.startedAt),end=start+raw.duration*1000;
    assert.equal(raw.tourney.series_type,1);
    assert(Number.isSafeInteger(raw.duration) && raw.duration>0 && raw.duration===row.duration,'duration conflict');
    assert.equal(start,row.begin*1000,'start conflict');
    for(const source of [od,valve,panda,r])assert(end<=Date.parse(source.source.fetchedAt),'receipt predates map end');
    return {id,start,end,seriesGame:raw.tourney.series_game,radiantTeamId:m.radiantTeamId,direTeamId:m.direTeamId};
  });
  assert.equal(series.start_time*1000,maps[0].start);
  const positions=auditPositions(meeting.games,ids,maps);
  return {format:'epl-group-a-retrospective-map-order-v1',fixture,stage,edition:meeting.edition,league,series:String(series.series_id),
    firstMapIdentityAnchor:anchor.map,nativeTeams:anchor.nativeTeams,valveBracketNodes:0,samePairBo3:samePair.length,positions,
    stageAuditSha256:auditSha,protocolBundleSha256:protocolSha,
    sources:{stage:panda.source,league:valve.source,mapList:od.source,protocols:protocols.map(r=>r.source)}};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  assert.equal(process.argv.length,3,'Expected archive directory');
  console.log(JSON.stringify(await replayEplMapOrder(process.argv[2]),null,2));
}
