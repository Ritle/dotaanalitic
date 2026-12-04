import {assessPandaResult} from '../../apps/api/dist/modules/scenarios/journal-result-contract.js';
import stage from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

// Matches one completed map. The series result, forecast and scoring deadline are outside this projection.
export function checkRunningFirstMap(score,match,source,evidence){
  if(match.status!=='running' || match.number_of_games!==3 || match.match_type!=='best_of' ||
    String(match.tournament_id)!==stage.stage || String(match.serie_id)!=='11243' ||
    match.forfeit!==false || match.draw || match.game_advantage!==null)return {state:'meeting_unconfirmed'};
  const panda=assessPandaResult(match,{providerMatchId:score.meetingId,teamA:score.teamA,teamB:score.teamB,
    probability:null,issuedAt:null,createdAt:null,cutoffAt:null},source);
  if(panda.reason!=='NO_ISSUED_PROBABILITY')return {state:'provider_first_map_pending'};
  if(evidence?.state!=='first_map_bound')return {state:evidence?.state??'native_first_map_pending'};
  const {node,graph}=evidence,first=node.matches[0];
  const game=match.games.find(g=>String(g.id)===panda.providerGameId);
  const teams=[stage.teams[score.teamA],stage.teams[score.teamB]];
  if(!node.firstMapBound || !node.seriesId || !first || evidence.bindingSource!==stage.sourceSha256 ||
    !teams.every(id=>id && node.teams.includes(id)) || node.teams.length!==2 ||
    game.finished!==true || !Number.isSafeInteger(game.length) || game.length<=0 || game.length!==first.duration ||
    first.winner!==teams[panda.actualWinner==='A'?0:1])return {state:'first_map_binding_conflict'};
  const start=Date.parse(node.start),end=start+first.duration*1000;
  if(!(end<=Date.parse(graph.fetchedAt) && start<Date.parse(panda.endedAt) && Date.parse(panda.beganAt)<end))
    return {state:'first_map_clock_conflict'};
  const fallback=node.details.length===0?evidence.fallback:null;
  if(!node.details.length && !fallback)return {state:'first_map_detail_pending'};
  if(fallback?.error)return {state:'first_map_detail_pending',fallbackReason:fallback.error};
  if(fallback && (fallback.provider!=='opendota' || fallback.league!==stage.league || fallback.winner!==first.winner))
    return {state:'first_map_detail_conflict'};
  const details=fallback?[fallback]:node.details;
  if(!details.every(d=>d.id===first.id && d.start===node.start && d.duration===first.duration &&
    d.teams.length===2 && teams.every(t=>d.teams.includes(t)) && end<=Date.parse(d.fetchedAt) &&
    /^[a-f0-9]{64}$/.test(d.sha256)))return {state:'first_map_detail_conflict'};
  return {state:'corroborated',mapId:first.id,providerGameId:panda.providerGameId,source:fallback?'opendota':'valve'};
}

export async function resolveRunningFirstMap(score,match,source,evidence,previous,fetchClock){
  const check=proof=>checkRunningFirstMap(score,match,source,proof);
  const initial=check(evidence);
  if(initial.state==='corroborated' && previous?.lineup){
    if(check({...evidence,node:{...evidence.node,details:[]},fallback:previous}).state==='corroborated')
      evidence.comparisonFallback=previous;
  }
  if(initial.state!=='first_map_detail_pending')return initial;
  if(previous?.lineup && check({...evidence,fallback:previous}).state==='corroborated')evidence.fallback=previous;
  else if(fetchClock)evidence.fallback=await fetchClock(evidence.node);
  else return initial;
  return check(evidence);
}
