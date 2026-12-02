import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

export const sources=['openDota','stratz'];
export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const slots=[0,1,2,3,4,128,129,130,131,132];
const id=value=>/^[1-9]\d{0,18}$/.test(String(value))&&(typeof value!=='number'||Number.isSafeInteger(value))?String(value):null;

export function discoverMaps(nodes,plan) {
  const targets=[];
  for(const node of nodes) {
    if(!node.reportedStartAt||node.reportedStartAt<plan.windowStart||node.reportedStartAt>=plan.windowEnd)continue;
    if(node.reasons.some(reason=>reason!=='SOURCE_NODE_NOT_COMPLETED'))continue;
    if(node.teams.length!==2||new Set(node.teams).size!==2||node.teams.some(team=>!id(team)))continue;
    for(const map of node.matches) {
      if(!id(map.id)||!node.teams.includes(map.winner)||!Number.isSafeInteger(map.duration)||map.duration<=0)continue;
      targets.push({mapId:map.id,nodeId:node.nodeId,teams:node.teams,winner:map.winner,duration:map.duration});
    }
  }
  return targets;
}

export function projectDetail(source,map,target,league,fetchedAt) {
  const open=source==='openDota';
  const mapId=id(open?map.match_id:map.id);
  const started=open?map.start_time:map.startDateTime;
  const duration=open?map.duration:map.durationSeconds;
  const radiant=id(open?map.radiant_team_id:map.radiantTeamId);
  const dire=id(open?map.dire_team_id:map.direTeamId);
  const radiantWon=open?map.radiant_win:map.didRadiantWin;
  const ended=Number.isSafeInteger(started)&&started>0&&Number.isSafeInteger(duration)&&duration>0&&started+duration<253402300800
    ?(started+duration)*1000:null;
  const endValid=ended!==null&&ended<=Date.parse(fetchedAt)&&(open||map.endDateTime===ended/1000);
  const sameMatch=mapId===target.mapId&&id(open?map.leagueid:map.leagueId)===league;
  const sameTeams=radiant!==dire&&target.teams.includes(radiant)&&target.teams.includes(dire);
  const resultMatches=sameMatch&&sameTeams&&typeof radiantWon==='boolean'&&(radiantWon?radiant:dire)===target.winner;
  const players=Array.isArray(map.players)?map.players.map(p=>{
    const slot=open?p.player_slot:p.playerSlot;
    const account=id(open?p.account_id:p.steamAccountId);
    return {slot,account,sideCorrect:open||p.isRadiant===(slot<128)};
  }):[];
  const valid=players.filter(p=>slots.includes(p.slot)&&p.account&&Number(p.account)<4294967295&&p.sideCorrect);
  const full=players.length===10&&valid.length===10&&new Set(valid.map(p=>p.slot)).size===10&&new Set(valid.map(p=>p.account)).size===10;
  const complete=resultMatches&&endValid&&duration===target.duration&&full;
  const lineupSha256=complete?sha(JSON.stringify(valid.sort((a,b)=>a.slot-b.slot).map(p=>[p.slot,p.account]))):null;
  return {complete,resultMatches,fullLineups:full,durationMatches:duration===target.duration,
    startedAt:endValid?new Date(started*1000).toISOString():null,
    endedAt:endValid?new Date(ended).toISOString():null,lineupSha256,
    radiantTeamId:radiant,direTeamId:dire};
}

export function timingState(graphs,attempts) {
  const figures=new Map();
  for(const graph of graphs.toSorted((a,b)=>a.fetchedAt.localeCompare(b.fetchedAt)))for(const target of graph.maps){
    const row=figures.get(target.mapId);
    if(!row)figures.set(target.mapId,{target,discoveredAt:graph.fetchedAt,graphSha:graph.bodySha256,attempts:[],conflict:false});
    else if(JSON.stringify(target)!==JSON.stringify(row.target))row.conflict=true;
  }
  for(const attempt of attempts.toSorted((a,b)=>a.fetchedAt.localeCompare(b.fetchedAt))){
    const row=figures.get(attempt.mapId);
    assert(row&&sources.includes(attempt.source)&&attempt.fetchedAt>=row.discoveredAt,'Invalid detail receipt');
    row.attempts.push(attempt);
  }
  return [...figures.values()].sort((a,b)=>a.discoveredAt.localeCompare(b.discoveredAt)||a.target.mapId.localeCompare(b.target.mapId));
}

export function dueSources(row,plan,now) {
  if(row.conflict)return [];
  return sources.filter(source=>{
    const attempts=row.attempts.filter(r=>r.source===source);
    return attempts.length<plan.maxAttemptsPerSource&&!attempts.some(r=>r.detail?.complete)&&
      (!attempts.length||now>=Math.max(Date.parse(attempts.at(-1).fetchedAt)+plan.minRetryMinutes*60000,Date.parse(attempts.at(-1).retryAt??0)||0));
  });
}

export function summarize(rows) {
  const full=source=>rows.filter(r=>!r.conflict&&r.attempts.some(a=>a.source===source&&a.detail?.complete)).length;
  return {maps:rows.length,conflicts:rows.filter(r=>r.conflict).length,complete:Object.fromEntries(sources.map(s=>[s,full(s)])),
    rows:rows.map(row=>{
      const first=Object.fromEntries(sources.map(source=>{
        const receipt=row.conflict?null:row.attempts.find(a=>a.source===source&&a.detail?.complete);
        return [source,receipt?{...receipt,afterDiscoveryMs:Date.parse(receipt.fetchedAt)-Date.parse(row.discoveredAt),
          afterEndMs:Date.parse(receipt.fetchedAt)-Date.parse(receipt.detail.endedAt)}:null];
      }));
      const a=first.openDota?.detail,b=first.stratz?.detail;
      return {...row,first,detailsAgree:a&&b?a.lineupSha256===b.lineupSha256&&a.startedAt===b.startedAt&&
        a.radiantTeamId===b.radiantTeamId&&a.direTeamId===b.direTeamId:null};
    })};
}
