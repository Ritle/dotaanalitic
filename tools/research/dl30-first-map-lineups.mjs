import assert from 'node:assert/strict';
import stage from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import {sha} from './research-inputs.mjs';

export const lineupPolicy='first-map-accounts-v1';
const validAccount=id=>typeof id==='string' && /^[1-9]\d{0,9}$/.test(id) && Number(id)<4294967295;
export const hasBothFives=teams=>teams.length===2 && teams.every(ids=>ids.length===5 && ids.every(validAccount)) &&
  new Set(teams.flat()).size===10;
const ordered=ids=>ids.toSorted((a,b)=>Number(a)-Number(b));

export function frozenAccounts(score,inputBody){
  assert.equal(sha(inputBody),score.inputSha256);
  const input=JSON.parse(inputBody);
  assert.equal(input.meeting.providerMatchId,score.meetingId);
  const sides=input.sides??[];
  return [score.teamA,score.teamB].map(teamId=>
    sides.find(s=>s.providerTeamId===teamId)?.players.map(p=>p.accountId)??[]);
}

function actualAccounts(detail,nativeTeams){
  const slots=[0,1,2,3,4,128,129,130,131,132];
  if(!Array.isArray(detail.lineup) || detail.lineup.length!==10 ||
    detail.lineup.some(row=>!Array.isArray(row) || row.length!==2 || !slots.includes(row[0])) ||
    new Set(detail.lineup.map(([slot])=>slot)).size!==10)return null;
  const teams=nativeTeams.map(id=>{
    const side=detail.teams.indexOf(id);
    return detail.lineup.filter(([slot])=>(slot<128?0:1)===side).map(([,account])=>account);
  });
  return hasBothFives(teams)?teams.map(ordered):null;
}

export function compareFirstMapLineups(score,expected,link,valve){
  if(!hasBothFives(expected))return {status:'expected_unavailable'};
  const mapId=link.valveState==='corroborated'?link.firstMapId:
    link.runningFirstMap?.state==='corroborated'?link.runningFirstMap.mapId:null;
  if(!mapId)return {status:'awaiting_first_map_evidence'};
  const providerIds=[score.teamA,score.teamB];
  const nativeTeams=providerIds.map(id=>stage.teams[id]);
  const receipts=valve.node.details.length?[...valve.node.details,valve.comparisonFallback]:[valve.fallback];
  const observations=receipts.filter(d=>d?.id===mapId && d.lineup).map(d=>actualAccounts(d,nativeTeams));
  if(!observations.length || observations.some(t=>t===null))return {status:'actual_unavailable',mapId};
  const [actual]=observations;
  if(observations.some(t=>JSON.stringify(t)!==JSON.stringify(actual)))return {status:'conflicting_receipts',mapId};
  const teams=providerIds.map((teamId,i)=>({
    teamId,expectedOnly:ordered(expected[i].filter(id=>!actual[i].includes(id))),
    actualOnly:actual[i].filter(id=>!expected[i].includes(id))
  }));
  const native=valve.node.details.some(d=>d.id===mapId && d.lineup);
  const source=native && valve.comparisonFallback?'valve+opendota':native?'valve':'opendota';
  return {status:teams.some(t=>t.actualOnly.length)?'account_difference':'matched',mapId,source,teams};
}
