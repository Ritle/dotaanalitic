import assert from 'node:assert/strict';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';

const equalSet=(left,right)=>new Set(left).size===left.length && new Set(right).size===right.length &&
  left.length===right.length && left.every(x=>right.includes(x));

export function seriesLabel(row,node,maps,fetchedAt) {
  const unavailable=reason=>({seriesId:row.seriesId,status:'unavailable',reason});
  if (!node || node.reasons.length || node.leagueId!==row.edition || node.providerSeriesId!==row.seriesId ||
      node.bestOf!==3 || !equalSet(node.mapIds,row.mapIds) || !equalSet(node.teams,[row.teamAId,row.teamBId]) ||
      ![2,3].includes(row.mapIds.length)) return unavailable('SERIES_MEMBERSHIP');
  const ordered=row.mapIds.map(id=>maps.get(id));
  if (ordered.some(m=>!m)) return unavailable('MISSING_MAP');
  ordered.sort((a,b)=>a.start_time-b.start_time);
  if (new Date(ordered[0].start_time*1000).toISOString()!==row.cutoffAt ||
      ordered[0].match_id!==row.scenario.targetMatchId) return unavailable('FIRST_MAP');
  const wins=[0,0], played=[];
  let changed=false,unknown=false,previousEnd=0;
  for (const m of ordered) {
    const official=node.matches.find(x=>x.id===m.match_id);
    if (!official || m.leagueid!==row.edition || m.series_id!==row.seriesId || m.series_type!==1 ||
        !['professional','premium'].includes(m.tier) || !equalSet([m.radiant_team_id,m.dire_team_id],node.teams) ||
        typeof m.radiant_win!=='boolean' || !Number.isSafeInteger(m.duration) || m.duration<=0 ||
        !Number.isSafeInteger(m.start_time) || m.start_time<previousEnd || Math.max(...wins)>=2)
      return unavailable('MAP_METADATA_OR_ORDER');
    const end=m.start_time+m.duration;
    if (end*1000>Date.parse(fetchedAt) || official.duration!==m.duration) return unavailable('MAP_COMPLETION');
    const winner=m.radiant_win?m.radiant_team_id:m.dire_team_id;
    if (winner!==official.winner) return unavailable('MAP_WINNER_DISAGREEMENT');
    wins[winner===row.teamAId?0:1]++;
    previousEnd=end;
    const radiantA=m.radiant_team_id===row.teamAId;
    const slots=[0,1,2,3,4,128,129,130,131,132];
    const identified=Array.isArray(m.slots) && slots.length===m.slots.length && slots.every((s,i)=>s===m.slots[i]) &&
      Array.isArray(m.players) && m.players.length===10 && m.players.every(p=>typeof p==='string' && /^[1-9]\d*$/.test(p)) && new Set(m.players).size===10;
    const expected=[row.scenario.teamA,row.scenario.teamB].map(t=>t.map(p=>p.accountId));
    const same=identified && equalSet(expected[radiantA?0:1],m.players.slice(0,5)) && equalSet(expected[radiantA?1:0],m.players.slice(5));
    if (m===ordered[0] && !same) return unavailable('FIRST_LINEUP_DISAGREEMENT');
    if (!identified) unknown=true; else if (!same) changed=true;
    played.push({mapId:m.match_id,winner,startedAt:new Date(m.start_time*1000).toISOString(),completedAt:new Date(end*1000).toISOString()});
  }
  if (Math.max(...wins)!==2 || !node.teams.every((t,i)=>node.score[i]===wins[t===row.teamAId?0:1]))
    return unavailable('TERMINAL_SCORE');
  return {seriesId:row.seriesId,status:'verified',teamAWon:wins[0]===2,score:wins,maps:played,
    lineupStratum:changed?'changed':unknown?'unknown':'same_fives'};
}

function summary(rows,key,bins) {
  const observations=rows.map(r=>({probability:r[key],teamAWon:r.y===1}));
  const {n,accuracyN,correct,accuracy,brier,logLoss,ties}=forecastMetrics(observations);
  const reliability=bins.slice(0,-1).map((lower,i)=>{
    const upper=bins[i+1];
    const group=rows.filter(r=>r[key]>=lower && (r[key]<upper || upper===1));
    const p=group.reduce((s,r)=>s+r[key],0),y=group.reduce((s,r)=>s+r.y,0);
    return {lower,upper,n:group.length,meanProbability:group.length?p/group.length:null,observedWinRate:group.length?y/group.length:null};
  });
  return {n,accuracyN,correct,accuracy,ties,brier,logLoss,reliability,
    absoluteMeanBias:n?Math.abs(rows.reduce((s,r)=>s+r[key]-r.y,0))/n:null,
    ece:n?reliability.reduce((s,b)=>s+b.n*Math.abs(b.meanProbability-b.observedWinRate),0)/n:null};
}

function upper(values,q) {
  values.sort((a,b)=>a-b);
  const i=(values.length-1)*q;
  return values[Math.floor(i)]+(values[Math.ceil(i)]-values[Math.floor(i)])*(i-Math.floor(i));
}
function pairedBootstrap(rows,rules) {
  const config=rules.bootstrap;
  assert(config.rng==='Mulberry32' && config.unit==='series' && config.quantileInterpolation==='linear_index_n_minus_one_times_q');
  let state=config.seed>>>0;
  function random() {
    state=(state+0x6D2B79F5)>>>0;
    let t=Math.imul(state^(state>>>15),state|1);
    t^=t+Math.imul(t^(t>>>7),t|61);
    return ((t^(t>>>14))>>>0)/4294967296;
  }
  function loss(p,y) {
    const clipped=Math.max(rules.probabilityClip,Math.min(1-rules.probabilityClip,p));
    return y?-Math.log(clipped):-Math.log1p(-clipped);
  }
  const values=rows.map(({candidate:p,map,constant,y})=>{
    const bin=rules.bins.slice(1).findIndex(u=>p<u || u===1);
    return {bin,gap:p-y,delta:[(p-y)**2-(constant-y)**2,loss(p,y)-loss(constant,y),
      (p-y)**2-(map-y)**2,loss(p,y)-loss(map,y)]};
  });
  const draws=[[],[],[],[],[]];
  for (let i=0;i<config.pairedDraws;i++) {
    const gaps=Array(rules.bins.length-1).fill(0),sums=[0,0,0,0];
    for (let j=0;j<rows.length;j++) {
      const r=values[Math.floor(random()*rows.length)];
      r.delta.forEach((v,k)=>{sums[k]+=v;});
      gaps[r.bin]+=r.gap;
    }
    sums.forEach((v,k)=>draws[k].push(v/rows.length));
    draws[4].push(gaps.reduce((s,v)=>s+Math.abs(v),0)/rows.length);
  }
  const [constantBrier,constantLogLoss,mapBrier,mapLogLoss,ece]=draws.map(d=>upper(d,config.upperQuantile));
  return {constantBrier,constantLogLoss,mapBrier,mapLogLoss,ece};
}

export function assess(reg,labels) {
  const fixed=reg.rows.filter(r=>r.included);
  assert(equalSet(fixed.map(r=>r.seriesId),labels.map(l=>l.seriesId)),'missing or duplicate label decision');
  const byId=new Map(labels.map(l=>[l.seriesId,l]));
  const rows=fixed.filter(r=>byId.get(r.seriesId).status==='verified').map(r=>{
    const l=byId.get(r.seriesId); assert.equal(typeof l.teamAWon,'boolean');
    const map=eloLink(r.eloDifference);
    return {id:r.seriesId,edition:r.edition,cutoff:r.cutoffAt,stratum:l.lineupStratum,y:Number(l.teamAWon),
      map,candidate:seriesCandidateProbability(map,3),constant:0.5};
  }).sort((a,b)=>a.cutoff.localeCompare(b.cutoff) || Number(BigInt(a.id)-BigInt(b.id)));
  const rules=reg.assessment.rules,coverage=rows.length/reg.denominator;
  const model=summary(rows,'candidate',rules.bins),map=summary(rows,'map',rules.bins),constant=summary(rows,'constant',rules.bins);
  const halves=[rows.slice(0,Math.floor(rows.length/2)),rows.slice(Math.floor(rows.length/2))].map(slice=>{
    const c=summary(slice,'candidate',rules.bins),b=summary(slice,'constant',rules.bins);
    return {n:slice.length,brierDelta:slice.length?c.brier-b.brier:null,logLossDelta:slice.length?c.logLoss-b.logLoss:null};
  });
  const upper95=rows.length?pairedBootstrap(rows,rules):null;
  const checks={sample:rows.length>=rules.minimumSeriesPerFormat,events:new Set(rows.map(r=>r.edition)).size>=rules.minimumEventsPerFormat,
    coverage:coverage>=rules.minimumCoverage,brier:!!rows.length && model.brier<=rules.maximumBrier,
    logLoss:!!rows.length && model.logLoss<=rules.maximumLogLoss,ece:!!rows.length && model.ece<=rules.maximumEce,
    bias:!!rows.length && model.absoluteMeanBias<=rules.maximumMeanProbabilityBias,eceUpper95:!!upper95 && upper95.ece<=rules.maximumEceUpper95,
    constantBaseline:!!upper95 && upper95.constantBrier<0 && upper95.constantLogLoss<0,
    mapBaseline:!!upper95 && upper95.mapBrier<=0.01 && upper95.mapLogLoss<=0.01,
    chronologicalStability:halves.every(h=>h.n>=50 && h.brierDelta<=0.02 && h.logLossDelta<=0.04)};
  return {passed:Object.values(checks).every(Boolean),checks,coverage,model,map,constant,upper95,halves,
    strata:Object.fromEntries(['same_fives','changed','unknown'].map(s=>[s,rows.filter(r=>r.stratum===s).length])),
    byEdition:Object.fromEntries(reg.window.editionIds.map(id=>[id,summary(rows.filter(r=>r.edition===id),'candidate',rules.bins)]))};
}
