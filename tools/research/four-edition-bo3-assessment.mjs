// The Wallachia evaluator remains hash-bound to its archived terminal report.
// This revision scores the probabilities issued at registration.
import assert from 'node:assert/strict';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { midpointProbability } from './bo3-midpoint-development.mjs';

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
  assert.deepEqual(labels.map(l=>l.seriesId).sort(),fixed.map(r=>r.seriesId).sort());
  assert.equal(new Set(labels.map(l=>l.seriesId)).size,fixed.length);
  const byId=new Map(labels.map(l=>[l.seriesId,l]));
  const rows=fixed.filter(r=>byId.get(r.seriesId).status==='verified').map(r=>{
    const l=byId.get(r.seriesId); assert.equal(typeof l.teamAWon,'boolean');
    const {candidate,map,constant}=r.probabilities;
    assert.equal(map,eloLink(r.eloDifference));
    assert.equal(candidate,midpointProbability(map));
    assert.equal(constant,0.5);
    return {id:r.seriesId,edition:r.edition,cutoff:r.cutoffAt,stratum:l.lineupStratum,y:Number(l.teamAWon),
      map,candidate,constant,previousBo3:r.probabilities.previousBo3};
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
    descriptivePreviousBo3:summary(rows,'previousBo3',rules.bins),
    strata:Object.fromEntries(['same_fives','changed','unknown'].map(s=>[s,rows.filter(r=>r.stratum===s).length])),
    byEdition:Object.fromEntries(reg.window.editionIds.map(id=>[id,summary(rows.filter(r=>r.edition===id),'candidate',rules.bins)]))};
}
