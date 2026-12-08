import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './research-inputs.mjs';
import {discoverUnbracketedSeries,unbracketedSeries} from './dl30-playoff-bracket-binding.mjs';
import {replayEplMapOrder} from './audit-epl-group-a-map-order.mjs';

const manifest=new URL('../../docs/evidence/bo3-stage-source-audit-20261208.json',import.meta.url);
const manifestSha='f7386ac2a71acb1c1d2dbb8286128542890ada4d06b379afb65c6ca3274188c2';
const league='19944', edition='11267';

// Inspect the whole league before supplying any candidate team IDs to the monitor.
// Times can identify a candidate even when there is no evidence for its PandaScore team links.
export function replayWindows(games,series,clocks,leagueId){
  const windows=games.toSorted((a,b)=>a.position-b.position);
  assert([2,3].includes(windows.length),'expected played BO3');
  const rows=clocks.rows.filter(r=>r.league===leagueId);
  if(rows.some(r=>!Number.isSafeInteger(r.begin) || r.begin<=0 || !Number.isSafeInteger(r.duration) || r.duration<=0) ||
     new Set(rows.map(r=>r.match)).size!==rows.length)return {reason:'LEAGUE_CLOCKS_UNVERIFIED'};
  const maps=[];
  let lastProviderEnd=0,lastNativeEnd=0;
  for(const [i,g] of windows.entries()){
    const begin=Date.parse(g.begin),end=Date.parse(g.end);
    if(g.position!==i+1 || !(lastProviderEnd<=begin && begin<end && end<=Date.parse(clocks.fetchedAt)))
      return {reason:'PROVIDER_WINDOW_UNVERIFIED'};
    lastProviderEnd=end;
    const overlapping=rows.filter(r=>r.begin*1000<end && (r.begin+r.duration)*1000>begin);
    if(overlapping.length!==1)return {reason:overlapping.length?'AMBIGUOUS_MAP_WINDOW':'MAP_WINDOW_MISSING'};
    const [map]=overlapping;
    if(map.begin*1000<lastNativeEnd || (map.begin+map.duration)*1000>Date.parse(clocks.fetchedAt))
      return {reason:'NATIVE_WINDOW_UNVERIFIED'};
    lastNativeEnd=(map.begin+map.duration)*1000;
    maps.push(map);
  }
  const teams=[maps[0].radiant,maps[0].dire];
  if(new Set(teams).size!==2 || !teams.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id)) ||
     !maps.every(m=>teams.every(t=>[m.radiant,m.dire].includes(t))))return {reason:'NATIVE_PAIR_CONFLICT'};
  const first=windows[0];
  const discovery=discoverUnbracketedSeries(series,teams,{position:1,begin_at:first.begin,end_at:first.end},clocks,leagueId);
  if(!discovery.node)return {reason:discovery.reason};
  const mapIds=maps.map(m=>m.match);
  if(discovery.node.matches.length!==mapIds.length || !discovery.node.matches.every((m,i)=>m.id===mapIds[i]))
    return {reason:'SERIES_MAP_LIST_CONFLICT'};
  return {seriesId:discovery.node.seriesId,firstMapId:mapIds[0],mapIds,firstMapNativeSides:teams};
}

export async function replayCoverage(dir){
  const audit=await pinned(manifest,manifestSha);
  const read=key=>{const src=audit.privateInputs[key];return pinned(join(dir,src.file),src.fileSha256);};
  const [graphReceipt,times,schedule,rosters,identities,ordered]=await Promise.all([
    read('graph-'+league),read('times-'+league),read('schedule'),read('epl-roster-coverage'),read('epl-map-accounts'),replayEplMapOrder(dir)]);
  const graph=JSON.parse(graphReceipt.body);
  assert.equal(String(graph.info.league_id),league);
  assert.deepEqual(graph.node_groups,[]);
  assert.equal(times.source.endpoint,'/leagues/'+league+'/matches');
  const series=unbracketedSeries(graph.series_infos);
  const stages=audit.stages.filter(s=>s.edition===edition && s.pandaLeague==='5544');
  assert.deepEqual(stages.map(s=>s.stage).sort(),['22590','22591']);
  const fixtures=[];
  for(const stage of stages.toSorted((a,b)=>a.stage.localeCompare(b.stage))){
    const listing=await read('stage-'+stage.stage);
    assert.equal(stage.evidence.valveLeague,league);
    assert.equal(sha(graphReceipt.body),stage.evidence.decodedSha256);
    assert.equal(listing.source.endpoint,'/tournaments/'+stage.stage+'/matches?sort=id&per_page=100&page=1');
    const names=new Map(schedule.flatMap(p=>p.data.filter(m=>m.tournament?.providerTournamentId===stage.stage)
      .flatMap(m=>m.opponents.map(t=>[t.providerTeamId,t.name]))));
    const coverage=rosters.find(r=>r.stage===stage.stage);
    assert(coverage);
    for(const meeting of listing.rows){
      assert.equal(meeting.edition,edition);
      assert.equal(new Set(meeting.teams).size,2);
      const clocks=replayWindows(meeting.games,series,{rows:times.rows,fetchedAt:times.source.fetchedAt},league);
      const identity=identities.proof.find(p=>p.fixture===meeting.id);
      if(identity)assert.deepEqual(identity.teams.map(t=>t.team),meeting.teams);
      const anchorMatches=!!identity && identity.nativeTeams.length===2 && identity.map===clocks.firstMapId &&
        identity.nativeTeams.every((id,i)=>id===clocks.firstMapNativeSides[i]);
      const teams=meeting.teams.map(id=>{
        const roster=coverage.teams.find(t=>t.team===id);
        assert(roster,'missing roster coverage record');
        const side=anchorMatches && identity.teams.find(t=>t.team===id);
        return {id,name:names.get(id)??null,verifiedRosterAccounts:roster.verifiedDistinctAccounts,
          firstMapSideMatches:side?{radiant:side.radiantMatches,dire:side.direMatches}:null};
      });
      const tenAccounts=anchorMatches &&
        identity.teams.some(t=>t.radiantMatches===5 && t.direMatches===0) &&
        identity.teams.some(t=>t.direMatches===5 && t.radiantMatches===0);
      const protocolsReplayed=meeting.id===ordered.fixture && clocks.seriesId===ordered.series &&
        ordered.positions.length===clocks.mapIds.length && ordered.positions.every((p,i)=>p.mapId===clocks.mapIds[i]);
      fixtures.push({stage:stage.stage,fixture:meeting.id,playedMaps:meeting.games.length,teams,clocks,tenAccounts,protocolsReplayed,
        stageOrganizationDecisions:stage.activeStageOrganizationDecisions,pairReviewRevisions:stage.existingPairReviewRevisions});
    }
  }
  assert.equal(new Set(fixtures.map(r=>r.fixture)).size,fixtures.length,'fixture duplicated');
  const matched=fixtures.filter(r=>r.clocks.seriesId);
  const ids=matched.flatMap(r=>r.clocks.mapIds);
  assert.equal(new Set(ids).size,ids.length,'native map reused across fixtures');
  return {format:'epl-bo3-archive-coverage-v1',snapshotDate:'2026-12-08',edition,league,sourceManifestSha256:manifestSha,
    protocolBundleSha256:ordered.protocolBundleSha256,fixtures,totals:{archivedFixtures:fixtures.length,
      playedMaps:fixtures.reduce((n,r)=>n+r.playedMaps,0),clockMatchedSeries:matched.length,clockMatchedMaps:ids.length,
      firstMapsWithTenAccounts:fixtures.filter(r=>r.tenAccounts).length,seriesWithAllValveProtocolsReplayed:fixtures.filter(r=>r.protocolsReplayed).length}};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  assert.equal(process.argv.length,3,'Expected archive directory');
  console.log(JSON.stringify(await replayCoverage(process.argv[2]),null,2));
}
