import {sql} from '../../packages/db/dist/index.js';
import ids from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import {saveReview} from './import-bo3-binding.mjs';
import {sha} from './research-inputs.mjs';

// Keep incomplete entries visible: dropping a possible rematch could turn an ambiguous fixture into a match.
export function unbracketedSeries(infos){
  const claims=new Map();
  for(const s of infos)for(const id of s.match_ids.map(String))claims.set(id,(claims.get(id)??0)+1);
  return infos.map(s=>{
    const matches=s.match_ids.map(id=>({id:String(id)}));
    const start=Number.isSafeInteger(s.start_time) && s.start_time>0 && s.start_time<=253402300799
      ?new Date(s.start_time*1000).toISOString():null;
    return {seriesId:String(s.series_id),type:s.series_type,teams:[s.team_id_1,s.team_id_2].map(String),start,matches,
      complete:s.series_type===1 && !!start && [2,3].includes(matches.length) &&
        matches.every(m=>/^[1-9]\d*$/.test(m.id) && claims.get(m.id)===1)};
  });
}

export function discoverUnbracketedSeries(series,teams,game,clocks,league){
  const pending={reason:'NATIVE_MEMBERSHIP_UNVERIFIED'};
  const begin=Date.parse(game.begin_at),end=Date.parse(game.end_at);
  if(game.position!==1 || !(begin<end) || !(Date.parse(clocks.fetchedAt)>=end))return pending;
  const byId=Map.groupBy(clocks.rows,m=>m.match);
  const possible=[];
  for(const node of series){
    if([0,2].includes(node.type) || node.teams.some(t=>/^[1-9]\d*$/.test(t) && !teams.includes(t)))continue;
    const start=Date.parse(node.start);
    if(start>=end)continue;
    if(!node.complete || !teams.every(t=>node.teams.includes(t)))return pending;
    const rows=byId.get(node.matches[0].id);
    if(rows?.length!==1)return pending;
    const [map]=rows,finish=start+1000*map.duration;
    if(map.league!==league || (map.series!=null && map.series!==node.seriesId) || (map.type!=null && map.type!==1) ||
      start!==map.begin*1000 || !Number.isSafeInteger(map.duration) || map.duration<=0 ||
      !(finish<=Date.parse(clocks.fetchedAt)) || !teams.every(t=>[map.radiant,map.dire].includes(t)))return pending;
    if(begin<finish)possible.push({node,opening:map});
  }
  if(possible.length>1)return {reason:'AMBIGUOUS_SERIES'};
  if(!possible.length)return pending;
  // A second native game in the first PandaScore window also makes the opening ambiguous.
  const overlap=clocks.rows.filter(m=>m.league===league && teams.every(t=>[m.radiant,m.dire].includes(t)) &&
    m.begin*1000<end && (m.begin+m.duration)*1000>begin);
  return overlap.length===1 && overlap[0]===possible[0].opening?possible[0]:{reason:'AMBIGUOUS_SERIES'};
}

// Use identity and clocks to select a candidate before inspecting any winner.
export function discoverPlayoffNode(index,sides,firstGame,scope=ids){
  const teams=sides.map(id=>scope.teams[id]);
  if(teams.length!==2 || !teams.every(Boolean) || teams[0]===teams[1])return {reason:'TEAM_MAPPING_MISSING'};
  const begin=Date.parse(firstGame.begin_at),end=Date.parse(firstGame.end_at);
  if(firstGame.position!==1 || !(begin<end))return {reason:'FIXTURE_TIME_UNKNOWN'};
  if(index.unplaced?.some(s=>teams.every(id=>s.teams.includes(id)) && (s.startMs===null || s.startMs<end)))
    return {reason:'NATIVE_MEMBERSHIP_UNVERIFIED'};
  const possible=index.nodes.filter(node=>{
    if(!teams.every(id=>node.teams.includes(id)))return false;
    const start=Date.parse(node.start),duration=node.matches[0]?.duration;
    if(start>=end)return false;
    return !Number.isFinite(start) || !Number.isSafeInteger(duration) || duration<=0 || start+duration*1000>begin;
  });
  if(possible.length>1)return {reason:'AMBIGUOUS_SERIES'};
  const [node]=possible;
  if(!node?.complete || !node.seriesId || !Number.isFinite(Date.parse(node.start)) ||
     !Number.isSafeInteger(node.matches[0]?.duration) || node.matches[0].duration<=0 ||
     index.nodes.filter(n=>n.seriesId===node.seriesId).length!==1)
    return {reason:'NATIVE_MEMBERSHIP_UNVERIFIED'};
  return {node};
}

export async function readBindingScope(tx,owner,meeting,scope=ids){
  const sides=[meeting.teamA,meeting.teamB];
  const {rows:[league]}=await sql`SELECT id FROM leagues WHERE opendota_league_id=${scope.league}`.execute(tx);
  if(!league)return {reason:'SCOPE_MAPPING_MISSING'};
  const teams=new Map();
  for(const {providerTeamId} of sides){
    const {rows}=await sql`SELECT t.id,d.native_id::text AS native,d.global_decision AS decision,d.stage_decision AS "stageDecision",
      d.conflict
      FROM bo3_team_decisions(${owner},${meeting.tournamentId},${providerTeamId},${scope.league}) d
      JOIN teams t ON t.opendota_team_id=d.native_id`.execute(tx);
    if(rows.length!==1)return {reason:'TEAM_MAPPING_MISSING'};
    if(rows[0].conflict || (scope.teams && rows[0].native!==scope.teams[providerTeamId]))return {reason:'TEAM_MAPPING_CONFLICT'};
    teams.set(providerTeamId,rows[0]);
  }
  return {league,teams};
}

// A global organization link alone establishes no native league for this stage.
export async function monitorDiscoveryScope(tx,owner,meeting){
  const {rows}=await sql`WITH reviewed AS (
      SELECT DISTINCT ON (panda_team_low,panda_team_high) opendota_league_id,source_ref
      FROM bo3_pair_reviews WHERE owner_user_id=${owner} AND panda_league_id=${meeting.leagueId}
        AND edition_id=${meeting.editionId} AND tournament_id=${meeting.tournamentId} AND recorded_at<=now()
      ORDER BY panda_team_low,panda_team_high,revision DESC
    ) SELECT league_id::text AS league FROM stage_history_organizations
      WHERE owner_user_id=${owner} AND tournament_id=${meeting.tournamentId} AND revoked_at IS NULL AND confirmed_at<=now()
    UNION SELECT opendota_league_id::text FROM reviewed WHERE source_ref NOT LIKE 'valve:bo3-monitor-v1/%'`.execute(tx);
  if(rows.length!==1)return {reason:rows.length?'SCOPE_MAPPING_CONFLICT':'SCOPE_MAPPING_MISSING'};
  const scope={league:rows[0].league};
  const binding=await readBindingScope(tx,owner,meeting,scope);
  if(binding.reason)return {reason:binding.reason};
  const teams=Object.fromEntries([...binding.teams].map(([panda,t])=>[panda,t.native]));
  if(new Set(Object.values(teams)).size!==2)return {reason:'TEAM_MAPPING_CONFLICT'};
  return {...scope,teams};
}

export async function savePlayoffBinding(tx,owner,meeting,played,node,graph,panda,receipts,scope=ids,prefix='valve:dl30-playoff-v1/',clocks){
  const sides=[meeting.teamA,meeting.teamB];
  const {league,teams,reason}=await readBindingScope(tx,owner,meeting,scope);
  if(reason)throw new Error(reason);
  const [a,b]=sides.map(t=>teams.get(t.providerTeamId).id);
  const {rows}=await sql`SELECT league_id,team_a_id,team_b_id,best_of FROM series WHERE provider='opendota'
    AND provider_series_id=${node.seriesId} FOR UPDATE`.execute(tx);
  if(!rows.length)await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of,status)
    VALUES(${league.id},${a},${b},'opendota',${node.seriesId},3,'completed')`.execute(tx);
  else if(rows.length!==1 || rows[0].league_id!==league.id || rows[0].best_of!==3 ||
    ![a,b].every(id=>[rows[0].team_a_id,rows[0].team_b_id].includes(id)))throw new Error('NATIVE_SERIES_CONFLICT');
  const report={scope:{...meeting,openDotaLeagueId:scope.league},teams:sides,fixture:meeting.providerMatchId,
    candidateSeriesId:node.seriesId,played:{startedAt:played.startedAt,endedAt:played.endedAt},
    maps:node.matches.map(m=>({openDotaMatchId:m.id})),
    bindingSha256:sha(JSON.stringify([meeting.providerMatchId,node.seriesId,
      clocks?['first-map-overlap-v1',node.matches[0].id,clocks.sha256,node.matches[0].sha256]:node.nodeId,
      graph.sha256,panda.payloadSha256,...receipts.map(r=>r.sha256)]))};
  const sources=clocks?[graph,panda,clocks,...node.matches,...receipts]:[graph,panda,...receipts];
  const fetchedAt=new Date(Math.max(...sources.map(r=>Date.parse(r.fetchedAt)))).toISOString();
  await saveReview(tx,owner,report,teams,league.id,fetchedAt,prefix);
  return {leagueId:league.id,teamAId:a,teamBId:b};
}
