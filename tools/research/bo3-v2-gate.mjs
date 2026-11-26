// Port of the pinned numerical gate. The parity test compares every decision and value.
import assert from 'node:assert/strict';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {scoreDirectEloBO3} from './direct-elo-bo3-spec.mjs';
import {frozenSpec,specSha256} from './direct-elo-bo3-assessment.mjs';
const bySeriesId=(a,b)=>Number(a.seriesId)-Number(b.seriesId);
function observation(row,edges) {
  const scores=scoreDirectEloBO3(3,{status:'ready',features:{eloDifference:row.difference}});
  const loss=probability=>forecastMetrics([{probability,teamAWon:row.teamAWon}]);
  const direct=loss(scores.directElo),constant=loss(scores.constant),iid=loss(scores.iidBO3);
  const upper=edges.findIndex(edge=>edge>scores.directElo);
  const bin=upper===-1?edges.length-2:upper-1;
  return {bin,residual:scores.directElo-Number(row.teamAWon),brier:direct.brier,logLoss:direct.logLoss,
    constantBrier:direct.brier-constant.brier,constantLogLoss:direct.logLoss-constant.logLoss,
    iidBrier:direct.brier-iid.brier,iidLogLoss:direct.logLoss-iid.logLoss};
}

function mulberry32(seed) {
  let state=seed>>>0;
  return ()=>{
    state=(state+0x6D2B79F5)>>>0;
    let t=Math.imul(state^(state>>>15),state|1);
    t^=t+Math.imul(t^(t>>>7),t|61);
    return ((t^(t>>>14))>>>0)/4294967296;
  };
}
const pairedKeys=['constantBrier','constantLogLoss','iidBrier','iidLogLoss'];
const mean=(rows,key)=>rows.reduce((sum,row)=>sum+row[key],0)/rows.length;
const ece=(bins,n)=>bins.reduce((sum,value)=>sum+Math.abs(value),0)/n;

function bootstrap(rows,policy) {
  const {seed,pairedDraws,upperQuantile}=policy.bootstrap;
  const random=mulberry32(seed),n=rows.length;
  const values=Object.fromEntries([...pairedKeys,'ece'].map(key=>[key,[]]));
  for(let draw=0;draw<pairedDraws;draw++){
    const totals={constantBrier:0,constantLogLoss:0,iidBrier:0,iidLogLoss:0};
    const bins=new Float64Array(policy.bins.length-1);
    for(let i=0;i<n;i++){
      const row=rows[Math.floor(random()*n)];
      for(const key of pairedKeys) totals[key]+=row[key];
      bins[row.bin]+=row.residual;
    }
    for(const key of pairedKeys) values[key].push(totals[key]/n);
    values.ece.push(ece(bins,n));
  }
  const index=(pairedDraws-1)*upperQuantile,lower=Math.floor(index);
  return Object.fromEntries(Object.entries(values).map(([key,sorted])=>{
    sorted.sort((a,b)=>a-b);
    return [key,sorted[lower]+(index-lower)*(sorted[Math.ceil(index)]-sorted[lower])];
  }));
}

const operators={'<':(a,b)=>a<b,'<=':(a,b)=>a<=b,'>=':(a,b)=>a>=b};
export function thresholdCheck(code,actual,operator,threshold) {
  assert(Object.hasOwn(operators,operator) && Number.isFinite(threshold));
  return {code,actual,operator,threshold,passed:Number.isFinite(actual) && operators[operator](actual,threshold)};
}

export async function assessHistorical(input) {
  const spec=await frozenSpec(),policy=spec.evaluation;
  assert.equal(new Set(input.rows.map(r=>r.meetingId)).size,input.rows.length,'duplicate series');
  assert(input.rows.every(r=>!spec.scope.excludedDevelopmentEditionIds.includes(r.editionId)),'development edition');
  const ready=input.rows.filter(row=>row.status==='ready');
  for(const row of ready) {
    assert(row.startedAt<row.completedAt && row.completedAt<spec.scope.completedBefore,'series timing');
  }
  ready.sort((a,b)=>a.startedAt.localeCompare(b.startedAt)||bySeriesId(a,b));
  const n=ready.length,played=input.rows.length,split=Math.floor(n/2),checks=[];
  function check(code,actual,operator,threshold) {
    checks.push(thresholdCheck(code,actual,operator,threshold));
  }
  const report=status=>({format:'direct-elo-bo3-historical-v2',syntheticOnly:false,specSha256,deployable:false,
    activationAllowed:false,status,played,scored:n,excluded:input.rows.filter(r=>r.status==='unavailable').sort((a,b)=>Number(a.meetingId)-Number(b.meetingId)),
    checks,reasons:checks.filter(c=>!c.passed).map(c=>c.code)});
  check('COMPLETE_INVENTORY',Number(input.inventoryComplete),'>=',1);
  check('SCORED_SERIES',n,'>=',policy.minimumSeriesPerFormat);
  check('SCORED_EDITIONS',new Set(ready.map(r=>r.editionId)).size,'>=',policy.minimumEventsPerFormat);
  check('COVERAGE',played?n/played:null,'>=',policy.minimumCoverage);
  check('MINIMUM_HALF',split,'>=',50);
  if(checks.some(c=>!c.passed)) return report('insufficient_evidence');

  const rows=ready.map(row=>observation(row,policy.bins));
  const bins=new Float64Array(policy.bins.length-1);
  for(const row of rows) bins[row.bin]+=row.residual;
  const upper=bootstrap(rows,policy);
  check('BRIER',mean(rows,'brier'),'<=',policy.maximumBrier);
  check('LOG_LOSS',mean(rows,'logLoss'),'<=',policy.maximumLogLoss);
  check('MEAN_BIAS',Math.abs(mean(rows,'residual')),'<=',policy.maximumMeanProbabilityBias);
  check('ECE',ece(bins,n),'<=',policy.maximumEce);
  check('ECE_UPPER95',upper.ece,'<=',policy.maximumEceUpper95);
  for(const key of pairedKeys) {
    const rule=key.startsWith('iid')?policy.pairedUpper95.iidBO3:policy.pairedUpper95.constant;
    check(key+'Upper95',upper[key],rule.operator,rule.threshold);
  }
  for(const [label,half] of [['FIRST',rows.slice(0,split)],['SECOND',rows.slice(split)]]) {
    check(label+'_BRIER_DELTA',mean(half,'constantBrier'),'<=',0.02);
    check(label+'_LOG_LOSS_DELTA',mean(half,'constantLogLoss'),'<=',0.04);
  }
  return report(checks.every(c=>c.passed)?'passed':'failed');
}
