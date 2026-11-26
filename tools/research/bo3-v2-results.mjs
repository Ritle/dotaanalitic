import assert from 'node:assert/strict';
import {assessHistorical} from './bo3-v2-gate.mjs';
import {scoreDirectEloBO3} from './direct-elo-bo3-spec.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';

export function seriesLabel(row,maps,slots){
  const wins=new Map([[row.teamAId,0],[row.teamBId,0]]);
  let priorEnd=0,unknown=false,substitution=false;
  for(const id of row.mapIds){
    const m=maps.get(id);
    if(!m || m.series_id!==row.seriesId || String(m.leagueid)!==row.editionId ||
      !wins.has(m.radiant_team_id)||!wins.has(m.dire_team_id)||m.radiant_team_id===m.dire_team_id ||
      typeof m.radiant_win!=='boolean'||m.duration<=0 || m.start_time<priorEnd ||
      (!priorEnd && m.start_time!==row.start) || [...wins.values()].includes(2))return null;
    priorEnd=m.start_time+m.duration;
    const winner=m.radiant_win?m.radiant_team_id:m.dire_team_id;
    wins.set(winner,wins.get(winner)+1);
    const ten=lineup(slots[id]??[]);
    if(!ten){unknown=true;continue;}
    const sameA=m.radiant_team_id===row.teamAId;
    if(ten.some((account,i)=>!(i<5===sameA?row.a:row.b).includes(account)))substitution=true;
  }
  if(priorEnd!==row.end || ![...wins.values()].includes(2))return null;
  return {teamAWon:wins.get(row.teamAId)===2,substitution:substitution?'yes':unknown?'unknown':'no'};
}

export async function evaluate(features,labels,slots){
  const maps=new Map(labels.map(m=>[m.match_id,m])), observed=[],rows=[];
  assert.equal(maps.size,labels.length);
  const requested=features.rows.filter(r=>r.status==='ready').flatMap(r=>r.mapIds);
  assert.equal(requested.length,maps.size);assert(requested.every(id=>maps.has(id)));
  for(const r of features.rows.filter(r=>r.status!=='excluded')){
    const {editionId,meetingId,seriesId}=r;
    const outcome=r.status==='ready'?seriesLabel(r,maps,slots):null;
    if(!outcome){rows.push({editionId,meetingId,seriesId,status:'unavailable',reason:r.reason??'UNVERIFIED_TERMINAL_SCORE'});continue;}
    assert(Number.isFinite(r.difference));
    const probabilities=scoreDirectEloBO3(3,{status:'ready',features:{eloDifference:r.difference}});
    observed.push({editionId,meetingId,seriesId,...probabilities,...outcome});
    rows.push({editionId,meetingId,seriesId,status:'ready',difference:r.difference,teamAWon:outcome.teamAWon,
      startedAt:new Date(r.start*1000).toISOString(),completedAt:new Date(r.end*1000).toISOString()});
  }
  const gate=await assessHistorical({inventoryComplete:true,rows});
  function metrics(sample){
    const correct=sample.filter(r=>r.directElo!==0.5 && (r.directElo>0.5)===r.teamAWon).length;
    const ties=sample.filter(r=>r.directElo===0.5).length;
    return {n:sample.length,correct,ties,losses:Object.fromEntries(['directElo','iidBO3','constant'].map(key=>{
      const n=sample.length;
      return [key,{brier:n?sample.reduce((s,r)=>s+(r[key]-Number(r.teamAWon))**2,0)/n:null,
        logLoss:n?-sample.reduce((s,r)=>s+Math.log(r.teamAWon?r[key]:1-r[key]),0)/n:null}];
    }))};
  }
  return {gate,overall:metrics(observed),byEdition:Object.fromEntries(Object.entries(Object.groupBy(observed,r=>r.editionId)).map(([k,s])=>[k,metrics(s)])),
    substitutions:Object.fromEntries(Object.entries(Object.groupBy(observed,r=>r.substitution)).map(([k,v])=>[k,v.length])),observed};
}
