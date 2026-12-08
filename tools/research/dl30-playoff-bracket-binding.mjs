import {sql} from '../../packages/db/dist/index.js';
import ids from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import {saveReview} from './import-bo3-binding.mjs';
import {sha} from './research-inputs.mjs';

// Use identity and clocks to select a candidate before inspecting any winner.
export function discoverPlayoffNode(index,sides,firstGame){
  const teams=sides.map(id=>ids.teams[id]);
  if(teams.length!==2 || !teams.every(Boolean) || teams[0]===teams[1])return {reason:'TEAM_MAPPING_MISSING'};
  const begin=Date.parse(firstGame.begin_at),end=Date.parse(firstGame.end_at);
  if(firstGame.position!==1 || !(begin<end))return {reason:'FIXTURE_TIME_UNKNOWN'};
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

export async function readBindingScope(tx,owner,meeting){
  const sides=[meeting.teamA,meeting.teamB];
  const {rows:[league]}=await sql`SELECT id FROM leagues WHERE opendota_league_id=${ids.league}`.execute(tx);
  if(!league)return {reason:'SCOPE_MAPPING_MISSING'};
  const teams=new Map();
  for(const {providerTeamId} of sides){
    const {rows}=await sql`SELECT t.id,d.global_decision AS decision,d.stage_decision AS "stageDecision",
      d.conflict OR d.native_id<>${ids.teams[providerTeamId]}::bigint AS conflict
      FROM bo3_team_decisions(${owner},${meeting.tournamentId},${providerTeamId},${ids.league}) d
      JOIN teams t ON t.opendota_team_id=d.native_id`.execute(tx);
    if(rows.length!==1)return {reason:'TEAM_MAPPING_MISSING'};
    if(rows[0].conflict)return {reason:'TEAM_MAPPING_CONFLICT'};
    teams.set(providerTeamId,rows[0]);
  }
  return {league,teams};
}

export async function savePlayoffBinding(tx,owner,meeting,played,node,graph,panda,receipts){
  const sides=[meeting.teamA,meeting.teamB];
  const {league,teams,reason}=await readBindingScope(tx,owner,meeting);
  if(reason)throw new Error(reason);
  const [a,b]=sides.map(t=>teams.get(t.providerTeamId).id);
  const {rows}=await sql`SELECT league_id,team_a_id,team_b_id,best_of FROM series WHERE provider='opendota'
    AND provider_series_id=${node.seriesId} FOR UPDATE`.execute(tx);
  if(!rows.length)await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of,status)
    VALUES(${league.id},${a},${b},'opendota',${node.seriesId},3,'completed')`.execute(tx);
  else if(rows.length!==1 || rows[0].league_id!==league.id || rows[0].best_of!==3 ||
    ![a,b].every(id=>[rows[0].team_a_id,rows[0].team_b_id].includes(id)))throw new Error('NATIVE_SERIES_CONFLICT');
  const report={scope:{...meeting,openDotaLeagueId:ids.league},teams:sides,fixture:meeting.providerMatchId,
    candidateSeriesId:node.seriesId,played:{startedAt:played.startedAt,endedAt:played.endedAt},
    maps:node.matches.map(m=>({openDotaMatchId:m.id})),
    bindingSha256:sha(JSON.stringify([meeting.providerMatchId,node.seriesId,node.nodeId,graph.sha256,panda.payloadSha256,...receipts.map(r=>r.sha256)]))};
  const fetchedAt=new Date(Math.max(...[graph,panda,...receipts].map(r=>Date.parse(r.fetchedAt)))).toISOString();
  await saveReview(tx,owner,report,teams,league.id,fetchedAt,'valve:dl30-playoff-v1/');
  return {leagueId:league.id,teamAId:a,teamBId:b};
}
